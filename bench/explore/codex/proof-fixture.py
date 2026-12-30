"""Generate original static data for a tool-delivery probe. No benchmark questions."""
import pathlib,random,sys
root=pathlib.Path(sys.argv[1])
root.mkdir()
rng=random.Random(1645029)
for batch in range(51):
 with (root/('ledger.py' if batch==0 else 'other%02d.py'%batch)).open('x') as out:
  for k in range(100):
   i=k+batch*100
   if batch:
    out.write('def amount_%04d(value):\n    return value + %d\n\n'%(i,i))
    continue
   name='reconcile_ledger_%03d'%k
   out.write('def '+name+'(receipt, record):\n')
   out.write('    """Reconcile this ledger record against its receipt."""\n')
   out.write('    marker = "seal-%012x"\n'%rng.getrandbits(48))
   out.write('    amount = sum(line["amount"] for line in receipt["items"])\n')
   out.write('    if receipt["issuer"] != record["issuer"]:\n        return None\n')
   out.write('    if record["currency"] != receipt["currency"]:\n        return None\n')
   out.write('    expected = record["expected"] + record.get("adjustment", 0)\n')
   out.write('    if record["revision"] == %d:\n        return (marker, amount == expected)\n'%k)
   out.write('    return '+('reconcile_ledger_%03d(receipt, record)'%(k+1) if k<99 else 'None')+'\n\n')
