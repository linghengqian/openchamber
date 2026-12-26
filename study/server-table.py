"""One line per start method and data size, averaged over repeats.

Usage: python3 -I server-table.py <artifact directory>
"""
import glob
import json
import os
import re
import sys
from importlib.util import module_from_spec, spec_from_file_location

here = os.path.dirname(os.path.abspath(__file__))
spec = spec_from_file_location('server_sum', os.path.join(here, 'server-sum.py'))
server_sum = module_from_spec(spec)
spec.loader.exec_module(server_sum)


def mean(values):
    return sum(values) / len(values)


def main(root):
    groups = {}
    for path in sorted(glob.glob(os.path.join(root, 'server-*', 'results.json'))):
        variant, scale = re.match(r'server-(.+)-(small|user)-\d+$', os.path.basename(os.path.dirname(path))).groups()
        results, rows = server_sum.read(path)
        at = {(r['label'], r['gc']): r for r in rows}
        total = lambda key: at[key]['own'] + at[key]['helpers']
        groups.setdefault((scale, variant), []).append({
            'fresh': total(('cold', False)),
            'idle': total(('after-idle', False)),
            'end': total(('after-reload', False)),
            'peak': max(r['peak'] for r in rows),
            'ready': results['readyMs'] / 1000,
            'cpu': rows[-1]['cpu'],
            'opencodeFresh': at[('cold', False)]['opencode'],
            'opencodeEnd': at[('after-reload', False)]['opencode'],
        })
    print('%-5s %-11s %s %6s %6s %6s %6s %6s %6s %6s %6s' % ('scale', 'variant', 'n', 'fresh', 'idle', 'end', 'peak', 'ready', 'cpu', 'oc0', 'oc1'))
    for (scale, variant), runs in sorted(groups.items()):
        m = {key: mean([run[key] for run in runs]) for key in runs[0]}
        print('%-5s %-11s %d %6.0f %6.0f %6.0f %6.0f %6.2f %6.1f %6.0f %6.0f' % (
            scale, variant, len(runs), m['fresh'], m['idle'], m['end'], m['peak'], m['ready'], m['cpu'], m['opencodeFresh'], m['opencodeEnd']))


if __name__ == '__main__':
    main(sys.argv[1])
