"""Bounded CSV/XLSX reader and flat attachment ZIP unpacker; no executable macros."""
import sys, csv, json, zipfile, pathlib, xml.etree.ElementTree as ET, datetime, re, uuid, shutil
MAX=5*1024*1024
HEADERS=['Entry Key','Recipient','Supply Date','Item Type','Serial or Stock Code','Quantity','Taken From','Source','Justification','Attachment File Names']
def bounded_read(z,name,budget):
    parts=[]
    with z.open(name) as src:
        while True:
            c=src.read(1024*1024)
            if not c:break
            budget[0]-=len(c)
            if budget[0]<0:raise ValueError('Workbook expands beyond safe limits')
            parts.append(c)
    return b''.join(parts)
def xlsx(file):
    with zipfile.ZipFile(file) as z:
        infos=z.infolist()
        if len(infos)>1000 or sum(i.file_size for i in infos)>32*MAX: raise ValueError('Workbook expands beyond safe limits')
        budget=[32*MAX]   # real bytes remaining across every part read (declared sizes can lie)
        if any('vbaproject' in i.filename.lower() for i in infos): raise ValueError('Macros are not supported')
        ns={'m':'http://schemas.openxmlformats.org/spreadsheetml/2006/main'}
        def xml(name):
            d=bounded_read(z,name,budget)
            if b'<!DOCTYPE' in d.upper() or b'<!ENTITY' in d.upper(): raise ValueError('Unsafe XML')
            return ET.fromstring(d)
        strings=[]
        if 'xl/sharedStrings.xml' in z.namelist():
            strings=[''.join(n.text or '' for n in x.findall('.//m:t',ns)) for x in xml('xl/sharedStrings.xml').findall('m:si',ns)]
        wb=xml('xl/workbook.xml'); first=wb.find('m:sheets/m:sheet',ns)
        if first is None: raise ValueError('Workbook has no sheet')
        rid=first.get('{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id')
        rel=xml('xl/_rels/workbook.xml.rels'); target=next((x.get('Target') for x in rel if x.get('Id')==rid),None)
        if not target: raise ValueError('Cannot locate first sheet')
        target=target.lstrip('/') if target.startswith('/') else 'xl/'+target
        if not re.fullmatch(r'xl/worksheets/[\w.-]+\.xml',target): raise ValueError('Unsupported worksheet path')
        for row in xml(target).findall('m:sheetData/m:row',ns):
            cells=['']*64
            for c in row.findall('m:c',ns):
                ref=c.get('r',''); col=re.match(r'[A-Z]+',ref)
                if not col: continue
                n=0
                for ch in col[0]:n=n*26+ord(ch)-64
                if n>64: raise ValueError('Too many columns')
                if c.find('m:f',ns) is not None: raise ValueError('Formulas are not supported; paste values first')
                v=c.findtext('m:v','',ns); t=c.get('t')
                if t=='s':v=strings[int(v)]
                elif t=='inlineStr':v=''.join(x.text or '' for x in c.findall('.//m:t',ns))
                cells[n-1]=v
            yield int(row.get('r','0')),cells

def read(file,name):
    if pathlib.Path(file).stat().st_size>MAX:raise ValueError('Spreadsheet maximum 5 MB')
    if name.lower().endswith('.csv'):
        with open(file,encoding='utf-8-sig',newline='') as f: rows=list(enumerate(csv.reader(f),1))
    elif name.lower().endswith('.xlsx'):rows=list(xlsx(file))
    else:raise ValueError('Only CSV and XLSX accepted')
    rows=[(n,r) for n,r in rows if any(str(v).strip() for v in r)]
    if not rows or len(rows)>501:raise ValueError('Use 1–500 data rows')
    headers=[str(v).strip().lower() for v in rows.pop(0)[1]]
    if any(headers.count(h.lower())!=1 for h in HEADERS):raise ValueError('Missing or duplicate template columns')
    out=[]
    for n,r in rows:
        d={h:str(r[i]).strip() if i<len(r) else '' for i,h in enumerate(headers) if h}
        v=d.get('supply date','')
        if name.lower().endswith('.xlsx') and re.fullmatch(r'\d{1,6}',v):d['supply date']=(datetime.date(1899,12,30)+datetime.timedelta(days=int(v))).isoformat()
        out.append({'row':n,**d})
    return out

# --- Archive safety (NFSR-SUP-011..014, FSR-SUP-068) ------------------------------------
# Every rule is enforced on REAL bytes while extracting; declared header sizes are never trusted.
MAX_ENTRIES=500; MAX_ENTRY=100*1024*1024; MAX_TOTAL=500*1024*1024; MAX_RATIO=100
ARCHIVE_EXT={'.zip','.jar','.7z','.rar','.tar','.gz','.tgz','.bz2','.xz','.zst','.cab','.iso'}
OOXML_EXT={'.docx','.xlsx'}   # legitimate attachments that are themselves ZIP containers
ARCHIVE_MAGIC=(b'\x1f\x8b',b'7z\xbc\xaf\x27\x1c',b'Rar!\x1a\x07',b'BZh',b'\xfd7zXZ\x00',b'\x28\xb5\x2f\xfd')
S_IFMT=0o170000; S_IFREG=0o100000
class ArchiveRejected(ValueError):pass
def looks_like_archive(head,ext):
    if head[:4] in (b'PK\x03\x04',b'PK\x05\x06') and ext not in OOXML_EXT:return True
    if any(head.startswith(m) for m in ARCHIVE_MAGIC):return True
    return len(head)>=262 and head[257:262]==b'ustar'
def check_entry_name(name):
    # The destination file is always a generated name, but a hostile entry name is refused outright.
    if not name or '\x00' in name or '\\' in name or name.startswith('/') or name in ('.','..'):raise ArchiveRejected('ZIP must contain flat regular files only')
    if pathlib.PurePosixPath(name).name!=name or pathlib.PureWindowsPath(name).drive or ':' in name:raise ArchiveRejected('ZIP must contain flat regular files only')
def unpack(file,dest):
    out=[]; total=0
    dest_dir=pathlib.Path(dest).resolve(); archive_size=pathlib.Path(file).stat().st_size
    if archive_size<1:raise ArchiveRejected('ZIP is empty')
    try:
        with zipfile.ZipFile(file) as z:
            infos=[i for i in z.infolist() if not i.is_dir()]
            if len(infos)>MAX_ENTRIES:raise ArchiveRejected('ZIP maximum 500 files')
            declared=0
            for i in infos:   # pass 1: metadata only, nothing written yet
                check_entry_name(i.filename)
                kind=(i.external_attr>>16)&S_IFMT
                if kind not in (0,S_IFREG):raise ArchiveRejected('ZIP may contain regular files only (links and device entries are not allowed)')
                if i.flag_bits&0x1:raise ArchiveRejected('Encrypted ZIP entries are not allowed')
                if pathlib.PurePosixPath(i.filename).suffix.lower() in ARCHIVE_EXT:raise ArchiveRejected('Nested archives are not allowed inside an import ZIP')
                if i.file_size>MAX_ENTRY:raise ArchiveRejected('ZIP exceeds safe unpacked size')
                declared+=i.file_size
            if declared>MAX_TOTAL or declared>MAX_RATIO*archive_size:raise ArchiveRejected('ZIP expansion ratio exceeds 100 to 1' if declared<=MAX_TOTAL else 'ZIP exceeds safe unpacked size')
            for i in infos:   # pass 2: bounded streaming extraction counting real bytes
                ext=pathlib.PurePosixPath(i.filename).suffix.lower(); p=dest_dir/uuid.uuid4().hex
                if p.parent!=dest_dir:raise ArchiveRejected('ZIP entry resolves outside staging')
                written=0
                with z.open(i) as src, open(p,'xb') as dst:
                    out.append({'path':str(p),'originalname':i.filename,'size':0})
                    head=b''
                    while True:
                        chunk=src.read(1024*1024)
                        if not chunk:break
                        if written==0:
                            head=chunk[:512]
                            if looks_like_archive(head,ext):raise ArchiveRejected('Nested archives are not allowed inside an import ZIP')
                        written+=len(chunk); total+=len(chunk)
                        if written>i.file_size or written>MAX_ENTRY:raise ArchiveRejected('ZIP exceeds safe unpacked size' if written>MAX_ENTRY else 'ZIP entry is larger than its declared size')
                        if total>MAX_TOTAL:raise ArchiveRejected('ZIP exceeds safe unpacked size')
                        if total>MAX_RATIO*archive_size:raise ArchiveRejected('ZIP expansion ratio exceeds 100 to 1')
                        dst.write(chunk)
                out[-1]['size']=written
    except ArchiveRejected:
        cleanup(out); raise
    except (zipfile.BadZipFile,zipfile.LargeZipFile,RuntimeError,OSError,EOFError,NotImplementedError) as e:
        cleanup(out); raise ArchiveRejected('ZIP could not be read safely: '+type(e).__name__)
    return out
def cleanup(items):
    for o in items:
        try:pathlib.Path(o['path']).unlink()
        except OSError:pass
try:
    print(json.dumps(read(sys.argv[2],sys.argv[3]) if sys.argv[1]=='read' else unpack(sys.argv[2],sys.argv[3])))
except Exception as e:
    print(str(e),file=sys.stderr);sys.exit(1)
