"""Parses Kausar's "WASITAH PUSAKA PERANCANGAN KAUSAR GROUP" sheet into
scripts/wasitah_pusaka.json for import-wasitah-pusaka-production.mjs.

WASITAH: case counts per daie per month (no package split), plus an "EM"
column with no month. PUSAKA: one row per case; the amount is CAJ. Excel
stored dd/mm text dates as mm/dd when the day was <= 12, so real date cells
are swapped back; two typos and one blank date are fixed by hand (see FIX).

Usage: python scripts/parse_wasitah_pusaka.py <sheet.xlsx>
"""
import sys, json, datetime, re, os
import openpyxl
wb = openpyxl.load_workbook(sys.argv[1], read_only=True, data_only=True)
def num(v):
  try: return float(v)
  except: return 0.0
out = {'wasitah': [], 'pusaka': []}
rows = list(wb['WASITAH'].iter_rows(values_only=True))
hi = next(i for i,r in enumerate(rows) if 'Nama Perunding' in [str(x).strip() if x else '' for x in r]); hdr = rows[hi]
c0 = [str(x).strip() if x else '' for x in hdr].index('Nama Perunding')
mcols = [(i, hdr[i].strftime('%Y-%m')) for i,h in enumerate(hdr) if isinstance(h, datetime.datetime)]
em = [i for i,h in enumerate(hdr) if str(h).strip()=='EM'][0]
for r in rows[hi+1:]:
  if not r[c0] or not str(r[c0]).strip() or str(r[c0]).strip().upper() in ('TOTAL', 'JUMLAH'): continue
  months = {mk: int(num(r[i])) for i, mk in mcols if num(r[i])}
  e = int(num(r[em]))
  if months or e: out['wasitah'].append({'name': str(r[c0]).strip(), 'group': str(r[c0+1]).strip(), 'months': months, 'em': e})
# Pusaka: Excel stored dd/mm text as mm/dd dates when the day was <= 12 -> swap back.
FIX = {'02/023/2026': '2026-03-02', '30/04/2027': '2026-04-30'}
prev = None
for r in list(wb['PUSAKA'].iter_rows(values_only=True))[3:]:
  if not r[3]: continue
  v = r[2]; note = None
  if isinstance(v, datetime.datetime):
    d = datetime.date(v.year, v.day, v.month).isoformat(); note = 'day/month swapped back'
  elif v is None:
    d = prev; note = 'no date in sheet: used previous row'
  else:
    s = str(v).strip()
    if s in FIX: d = FIX[s]; note = 'typo fixed'
    elif re.match(r'^\d{4}-\d{2}-\d{2}', s): d = s[:10]
    else:
      dd, mm, yy = s.split('/'); d = datetime.date(int(yy), int(mm), int(dd)).isoformat()
  prev = d
  out['pusaka'].append({'bil': int(num(r[1])), 'date': d, 'name': str(r[3]).strip(), 'quote': str(r[4]).strip(), 'amount': num(r[5]), 'group': str(r[6]).strip(), 'note': note})
json.dump(out, open(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'wasitah_pusaka.json'), 'w', encoding='utf8'), ensure_ascii=False, indent=1)
ds = sorted(p['date'] for p in out['pusaka'])
print('wasitah daie', len(out['wasitah']), 'cases', sum(sum(w['months'].values())+w['em'] for w in out['wasitah']), 'EM', sum(w['em'] for w in out['wasitah']))
print('pusaka cases', len(out['pusaka']), 'RM', sum(p['amount'] for p in out['pusaka']), 'dates', ds[0], ds[-1])
print('notes', [ (p['bil'],p['date'],p['note']) for p in out['pusaka'] if p['note'] and 'swapped' not in p['note']])
