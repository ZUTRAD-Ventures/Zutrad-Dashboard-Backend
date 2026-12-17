import csv, json, pathlib, subprocess, sys, tempfile, unittest, zipfile
ROOT=pathlib.Path(__file__).resolve().parents[1]
READER=ROOT/'scripts'/'supply-import-reader.py'
HEADERS=['Entry Key','Recipient','Supply Date','Item Type','Serial or Stock Code','Quantity','Taken From','Source','Justification','Attachment File Names']
class ReaderTests(unittest.TestCase):
    def setUp(self):self.temp=tempfile.TemporaryDirectory();self.p=pathlib.Path(self.temp.name)
    def tearDown(self):self.temp.cleanup()
    def invoke(self,*args):return subprocess.run([sys.executable,str(READER),*map(str,args)],capture_output=True,text=True)
    def make_csv(self,n):
        f=self.p/'sheet.csv'
        with f.open('w',newline='') as stream:
            w=csv.writer(stream);w.writerow(HEADERS)
            for i in range(n):w.writerow(['A','Client','2026-12-08','part','S',1,'','general_stock','',''])
        return f
    def test_group_keys_and_row_numbers(self):
        r=self.invoke('read',self.make_csv(2),'sheet.csv');self.assertEqual(r.returncode,0,r.stderr);self.assertEqual([x['row'] for x in json.loads(r.stdout)],[2,3]);self.assertEqual(json.loads(r.stdout)[1]['entry key'],'A')
    def test_500_rows_allowed_501_rejected(self):
        self.assertEqual(self.invoke('read',self.make_csv(500),'sheet.csv').returncode,0)
        self.assertNotEqual(self.invoke('read',self.make_csv(501),'sheet.csv').returncode,0)
    def test_wrong_format(self):self.assertNotEqual(self.invoke('read',self.make_csv(1),'sheet.xls').returncode,0)
    def test_flat_zip(self):
        f=self.p/'files.zip'
        with zipfile.ZipFile(f,'w') as z:z.writestr('Example.pdf',b'abc')
        r=self.invoke('unpack',f,self.p);self.assertEqual(r.returncode,0,r.stderr);self.assertEqual(json.loads(r.stdout)[0]['originalname'],'Example.pdf')
    def test_zip_traversal(self):
        f=self.p/'files.zip'
        with zipfile.ZipFile(f,'w') as z:z.writestr('../escape.pdf',b'x')
        self.assertNotEqual(self.invoke('unpack',f,self.p).returncode,0)

class ArchiveSafetyTests(unittest.TestCase):
    """NFSR-SUP-011 (path safety), 012 (regular files), 013 (nesting), 014 (expansion ratio)."""
    def setUp(self):self.temp=tempfile.TemporaryDirectory();self.p=pathlib.Path(self.temp.name);self.dest=self.p/'staging';self.dest.mkdir()
    def tearDown(self):self.temp.cleanup()
    def invoke(self,f):return subprocess.run([sys.executable,str(READER),'unpack',str(f),str(self.dest)],capture_output=True,text=True)
    def zip(self,entries,name='in.zip',compression=zipfile.ZIP_DEFLATED):
        f=self.p/name
        with zipfile.ZipFile(f,'w',compression) as z:
            for item in entries:
                info=item[0] if isinstance(item[0],zipfile.ZipInfo) else zipfile.ZipInfo(item[0])
                z.writestr(info,item[1],compress_type=compression)
        return f
    def special(self,name,mode):
        i=zipfile.ZipInfo(name);i.external_attr=mode<<16;return i
    def assertRejected(self,f,text):
        r=self.invoke(f);self.assertNotEqual(r.returncode,0,r.stdout);self.assertIn(text,r.stderr)
        self.assertEqual(list(self.dest.iterdir()),[],'rejected archive must leave nothing in staging')
    def test_011_traversal_absolute_and_drive_names_rejected(self):
        for n in ('../escape.pdf','/etc/passwd','sub/dir.pdf','C:evil.pdf','a\\b.pdf'):
            with self.subTest(n=n):self.assertRejected(self.zip([(n,b'x')]),'flat regular files')
        self.assertFalse((self.p/'escape.pdf').exists())
    def test_011_extraction_never_uses_entry_name_for_path(self):
        r=self.invoke(self.zip([('ok.pdf',b'%PDF-1.4 hello')]));self.assertEqual(r.returncode,0,r.stderr)
        out=json.loads(r.stdout)[0];self.assertEqual(pathlib.Path(out['path']).parent.resolve(),self.dest.resolve());self.assertNotIn('ok.pdf',out['path'])
    def test_012_symlink_rejected(self):self.assertRejected(self.zip([(self.special('link.pdf',0o120777),b'/etc/passwd')]),'regular files only')
    def test_012_device_and_fifo_and_socket_rejected(self):
        for mode in (0o020644,0o060644,0o010644,0o140644):
            with self.subTest(mode=oct(mode)):self.assertRejected(self.zip([(self.special('dev.pdf',mode),b'')]),'regular files only')
    def test_012_regular_unix_file_accepted(self):
        r=self.invoke(self.zip([(self.special('ok.pdf',0o100644),b'%PDF-1.4 x')]));self.assertEqual(r.returncode,0,r.stderr)
    def test_013_nested_archive_by_extension_rejected(self):
        inner=self.zip([('a.pdf',b'x')],'inner.zip').read_bytes()
        self.assertRejected(self.zip([('inner.zip',inner)]),'Nested archives')
        for ext in ('tar','gz','7z','rar'):
            with self.subTest(ext=ext):self.assertRejected(self.zip([('x.'+ext,b'data')]),'Nested archives')
    def test_013_nested_archive_disguised_by_name_rejected(self):
        inner=self.zip([('a.pdf',b'x')],'inner.zip').read_bytes()
        self.assertRejected(self.zip([('invoice.pdf',inner)]),'Nested archives')
        self.assertRejected(self.zip([('photo.png',b'\x1f\x8b\x08\x00'+b'0'*50)]),'Nested archives')
    def test_013_office_container_attachments_still_allowed(self):
        inner=self.zip([('[Content_Types].xml',b'<x/>'),('word/document.xml',b'<d/>')],'d.zip').read_bytes()
        r=self.invoke(self.zip([('memo.docx',inner)]));self.assertEqual(r.returncode,0,r.stderr)
    def test_014_zip_bomb_rejected_without_writing_it_all(self):
        f=self.zip([('big.pdf',b'%PDF-'+b'\0'*(40*1024*1024))])
        self.assertLess(f.stat().st_size,1024*1024);self.assertRejected(f,'100 to 1')
    def test_014_ratio_just_under_limit_accepted(self):
        import os;data=os.urandom(200_000)   # incompressible: ratio ~1
        r=self.invoke(self.zip([('r.pdf',b'%PDF-'+data)]));self.assertEqual(r.returncode,0,r.stderr)
    def test_014_lying_declared_size_is_caught_on_real_bytes(self):
        f=self.zip([('a.pdf',b'%PDF-'+b'A'*50_000)]);b=bytearray(f.read_bytes())
        cd=b.rfind(b'PK\x01\x02');b[cd+24:cd+28]=(10).to_bytes(4,'little')   # claim 10 bytes
        f.write_bytes(bytes(b))
        # CPython's zipfile may stop the read itself (BadZipFile) or our real-byte counter may; both must reject and leave nothing.
        r=self.invoke(f);self.assertNotEqual(r.returncode,0);self.assertRegex(r.stderr,'declared size|could not be read safely');self.assertEqual(list(self.dest.iterdir()),[])
    def test_encrypted_entry_rejected(self):
        f=self.zip([('a.pdf',b'%PDF-1')]);b=bytearray(f.read_bytes());cd=b.rfind(b'PK\x01\x02');b[cd+8]|=1;f.write_bytes(bytes(b))
        self.assertRejected(f,'Encrypted')
    def test_entry_count_limit(self):self.assertRejected(self.zip([(f'f{i}.pdf',b'%PDF-1') for i in range(501)]),'500 files')
    def test_corrupt_zip_rejected_cleanly(self):
        f=self.p/'bad.zip';f.write_bytes(b'PK\x03\x04'+b'x'*100);r=self.invoke(f);self.assertNotEqual(r.returncode,0)
if __name__=='__main__':unittest.main()
