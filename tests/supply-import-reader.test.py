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
if __name__=='__main__':unittest.main()
