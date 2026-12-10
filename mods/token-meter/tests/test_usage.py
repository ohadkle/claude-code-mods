import json
import sys
from datetime import datetime, timezone
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent.parent / 'hooks'))
import usage  # noqa: E402


@pytest.fixture
def root(tmp_path, monkeypatch):
    monkeypatch.setattr(usage, 'ROOT', tmp_path / 'projects')
    monkeypatch.setattr(usage, 'CACHE', tmp_path / 'cache.json')
    (tmp_path / 'projects' / 'p').mkdir(parents=True)
    return tmp_path / 'projects' / 'p'


def line(ts, model, i, o, cw, cr, mid):
    msg = {'id': mid, 'usage': {'input_tokens': i, 'output_tokens': o,
                                'cache_creation_input_tokens': cw, 'cache_read_input_tokens': cr}}
    if model is not None:
        msg['model'] = model
    return json.dumps({'type': 'assistant', 'timestamp': ts, 'requestId': mid, 'message': msg}) + '\n'


def write(folder, *lines):
    (folder / 's.jsonl').write_text(''.join(lines), encoding='utf-8')


TS = '2026-11-16T08:15:00Z'


def scanned():
    cache = usage.load_cache()
    usage.scan(cache)
    return cache['hours'][usage.hour_key(TS)]


def test_scan_buckets_by_model(root):
    write(root, line(TS, 'claude-opus-5-5', 10, 20, 30, 40, 'a'), line(TS, 'claude-sonnet-5-5', 1, 2, 3, 4, 'b'))
    entry = scanned()
    assert entry == {'claude-opus-5-5': [10, 20, 30, 40], 'claude-sonnet-5-5': [1, 2, 3, 4]}
    assert usage.flat(entry) == [11, 22, 33, 44]


def test_synthetic_skipped(root):
    write(root, line(TS, 'claude-opus-5-5', 1, 1, 1, 1, 'a'), line(TS, '<synthetic>', 5, 5, 5, 5, 'b'))
    assert scanned() == {'claude-opus-5-5': [1, 1, 1, 1]}


def test_missing_model_counted_as_unknown(root):
    write(root, line(TS, None, 1, 2, 3, 4, 'a'))
    assert scanned() == {'unknown': [1, 2, 3, 4]}


def test_old_cache_is_discarded(root):
    usage.CACHE.write_text(json.dumps({'files': {'x': {'offset': 999, 'last_ids': []}},
                                       'hours': {'2026-11-16T08': [1, 2, 3, 4]}}), encoding='utf-8')
    assert usage.load_cache() == {'version': usage.CACHE_VERSION, 'files': {}, 'hours': {}}


def test_v2_cache_with_old_bucket_is_discarded(root):
    usage.CACHE.write_text(json.dumps({'version': usage.CACHE_VERSION, 'files': {},
                                       'hours': {'2026-11-16T08': {'claude-opus-5-5': [1, 2, 3, 4]},
                                                 '2026-11-16T09': [1, 2, 3, 4]}}), encoding='utf-8')
    assert usage.load_cache() == {'version': usage.CACHE_VERSION, 'files': {}, 'hours': {}}


@pytest.mark.parametrize('model,name', [
    ('claude-opus-5-5', 'Opus 5.5'),
    ('claude-sonnet-5', 'Sonnet 5'),
    ('claude-haiku-5-5', 'Haiku 5.5'),
    ('claude-fable-5-2', 'Fable 5.2'),
    ('claude-opus-5-5-20261101', 'Opus 5.5'),
    ('gpt-x', 'gpt-x'),
    ('advisor:claude-opus-5-5', 'Opus 5.5 (advisor)'),
])
def test_model_name(model, name):
    assert usage.model_name(model) == name


def test_by_model_sorted_with_percent():
    rows = usage.by_model([
        {'claude-sonnet-5-5': [1, 2, 3, 9000]},
        {'claude-opus-5-5': [10, 20, 30, 0]},
    ])
    assert [r['model'] for r in rows] == ['claude-opus-5-5', 'claude-sonnet-5-5']
    assert [r['percent'] for r in rows] == [90.9, 9.1]
    assert rows[0] == {'model': 'claude-opus-5-5', 'name': 'Opus 5.5', 'input': 10, 'output': 20,
                       'cacheWrite': 30, 'cacheRead': 0, 'fresh': 60, 'percent': 90.9}


def test_empty_period_has_no_rows():
    assert usage.by_model([]) == []
    assert usage.by_model([{'m': [0, 0, 0, 5]}]) == []


def test_report_totals_unchanged(root, monkeypatch, capsys):
    now = datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')
    write(root, line(now, 'claude-opus-5-5', 10, 20, 30, 40, 'a'), line(now, 'claude-sonnet-5-5', 1, 2, 3, 4, 'b'))
    monkeypatch.setattr(sys, 'argv', ['usage.py'])
    usage.main()
    report = json.loads(capsys.readouterr().out)
    today, rows = report['today'], report['models']['today']
    for field in ('input', 'output', 'cacheWrite', 'cacheRead'):
        assert today[field] == sum(r[field] for r in rows)
    assert sum(r['fresh'] for r in rows) == today['input'] + today['output'] + today['cacheWrite'] == 66
    assert report['hour'] == today
    assert [r['name'] for r in report['models']['week']] == ['Opus 5.5', 'Sonnet 5.5']


def advisor_line(mid):
    it = lambda t, i, o, cw, cr, **kw: {'input_tokens': i, 'output_tokens': o, 'cache_creation_input_tokens': cw,
                                        'cache_read_input_tokens': cr, 'type': t, **kw}
    usage_ = {'input_tokens': 4, 'output_tokens': 930, 'cache_creation_input_tokens': 2531,
              'cache_read_input_tokens': 365599,
              'iterations': [it('message', 2, 295, 1409, 182095),
                             it('advisor_message', 179905, 2315, 0, 0, model='claude-opus-5-5'),
                             it('message', 2, 635, 1122, 183504)]}
    return json.dumps({'type': 'assistant', 'timestamp': TS, 'requestId': mid,
                       'message': {'id': mid, 'model': 'claude-sonnet-5-5', 'usage': usage_}}) + '\n'


def test_advisor_iterations_counted_separately(root):
    write(root, advisor_line('a'), advisor_line('a'), advisor_line('a'))
    assert scanned() == {'claude-sonnet-5-5': [4, 930, 2531, 365599], 'advisor:claude-opus-5-5': [179905, 2315, 0, 0]}


def test_band_version_matches_manifest():
    mod = Path(__file__).parent.parent
    version = json.loads((mod / '.claude-plugin' / 'plugin.json').read_text(encoding='utf-8'))['version']
    assert f"const VERSION = '{version}'" in (mod / 'hooks' / 'register.tsx').read_text(encoding='utf-8')
