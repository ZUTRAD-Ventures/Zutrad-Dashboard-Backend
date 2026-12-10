"""Bounded CSV/XLSX reader and flat attachment ZIP unpacker; no executable macros."""
import sys, csv, json, zipfile, pathlib, xml.etree.ElementTree as ET, datetime, re, uuid, shutil
MAX=5*1024*1024
HEADERS=['Entry Key','Recipient','Supply Date','Item Type','Serial or Stock Code','Quantity','Taken From','Source','Justification','Attachment File Names']
def xlsx(file):
    with zipfile.ZipFile(file) as z:
        infos=z.infolist()
        if len(infos)>1000 or sum(i.file_size for i in infos)>32*MAX: raise ValueError('Workbook expands beyond safe limits')
        if any('vbaproject' in i.filename.lower() for i in infos): raise ValueError('Macros are not supported')
        ns={'m':'http://schemas.openxmlformats.org/spreadsheetml/2006/main'}
        def xml(name):
            d=z.read(name)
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

def unpack(file,dest):
    out=[]; total=0
    with zipfile.ZipFile(file) as z:
        infos=z.infolist()
        if len(infos)>500:raise ValueError('ZIP maximum 500 files')
        for i in infos:
            if i.is_dir():continue
            name=i.filename
            if pathlib.PurePosixPath(name).name!=name or '\\' in name or name in ('.','..') or (i.external_attr>>16)&0o170000==0o120000:raise ValueError('ZIP must contain flat regular files only')
            total+=i.file_size
            if i.file_size>100*1024*1024 or total>500*1024*1024:raise ValueError('ZIP exceeds safe unpacked size')
            p=pathlib.Path(dest)/uuid.uuid4().hex
            with z.open(i) as src, p.open('wb') as dst:shutil.copyfileobj(src,dst)
            out.append({'path':str(p),'originalname':name,'size':i.file_size})
    return out
try:
    print(json.dumps(read(sys.argv[2],sys.argv[3]) if sys.argv[1]=='read' else unpack(sys.argv[2],sys.argv[3])))
except Exception as e:
    print(str(e),file=sys.stderr);sys.exit(1)
