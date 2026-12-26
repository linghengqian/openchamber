"""Renderer memory of the long-turn runs, one block per run.

Usage: python3 -I turn-sum.py <results.json>...
"""
import json
import os
import sys


def main(paths):
    for path in paths:
        with open(path) as handle:
            results = json.load(handle)
        giant = results.get('giant') or {}
        name = os.path.basename(os.path.dirname(path))
        print('== %s | turn %ss, %s' % (name, giant.get('seconds'), str(giant.get('outcome'))[:40]))
        print('   expanded:', giant.get('expanded'))
        samples = results.get('samples') or []
        if samples:
            heap = [s['heapUsed'] for s in samples]
            print('   while streaming: %d samples, elements %d..%d, JS heap %.0f..%.0f MB' % (
                len(samples), min(s['elements'] for s in samples), max(s['elements'] for s in samples), min(heap), max(heap)))
        for m in results['measurements']:
            page = m['page']
            print('   %-22s gc=%d renderer %6.1f  heap %6.1f  elements %6d  nodes %6d' % (
                m['label'][:22], bool(m.get('gc')), m['renderer']['privateFootprintMB'], page['jsHeapUsedMB'],
                page['elementsInDocument'], page['nodes']))


if __name__ == '__main__':
    main(sys.argv[1:])
