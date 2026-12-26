"""Server-side memory of study runs: the server process, the helpers it started, and OpenCode.

Usage: python3 -I server-sum.py <results.json>...
Prints one block per run: every measurement, then the helper processes at the end.
"""
import json
import re
import sys


def is_opencode(child):
    # Older results carry one string, newer ones the program name and its arguments.
    text = f"{child.get('program', '')} {child.get('cmd', '')}"
    return bool(re.search(r'opencode', text, re.I)) and re.search(r'(^| )serve( |$)', text) is not None


def read(path):
    with open(path) as handle:
        results = json.load(handle)
    rows = []
    for m in results['measurements']:
        server = m.get('server') or {}
        own = server.get('server') or {}
        children = server.get('children') or []
        opencode = [c for c in children if is_opencode(c)]
        helpers = [c for c in children if not is_opencode(c)]
        rows.append({
            'label': m['label'],
            'gc': bool(m.get('gc')),
            'own': own.get('pssMB'),
            'helpers': round(sum(c['pssMB'] for c in helpers), 1),
            'helperList': [(c.get('program', ''), c.get('cmd', '')[:50], c['pssMB']) for c in helpers],
            'opencode': opencode[0]['pssMB'] if opencode else None,
            'peak': own.get('peakRssMB'),
            'swap': own.get('swapMB'),
            'cpu': own.get('cpuSeconds'),
            'renderer': (m.get('renderer') or {}).get('privateFootprintMB'),
        })
    return results, rows


def main(paths):
    for path in paths:
        results, rows = read(path)
        print('==', path, '| ready', results.get('readyMs'), 'ms')
        for r in rows:
            print('  %-16s gc=%d server %6s helpers %6s opencode %6s peak %6s cpu %6s renderer %6s' % (
                r['label'][:16], r['gc'], r['own'], r['helpers'], r['opencode'], r['peak'], r['cpu'], r['renderer']))
        print('  helpers at the last measurement:', rows[-1]['helperList'])


if __name__ == '__main__':
    main(sys.argv[1:])
