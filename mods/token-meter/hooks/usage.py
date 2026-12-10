"""Sum token usage from every Claude Code transcript on this machine.

Reads ~/.claude/projects/**/*.jsonl incrementally (a cache keeps each file's
read offset and hourly buckets, split by model) and prints JSON: totals for
the last hour, today and the last 7 days, plus 24 hourly and 7 daily series, in
local time, and `models`: the same three periods split by model, with percent.
An optional argument, the 7-day limit window's start (ISO), adds the seven
days of that window (the first one partial) as `window`.
"""
import json
import re
import sys
from datetime import datetime, timedelta
from pathlib import Path

ROOT = Path.home() / '.claude' / 'projects'
KEEP_DAYS = 35
# v3: advisor calls counted. Each version has its own file, since an older copy
# of this mod may still be running and writing its own.
CACHE_VERSION = 3
CACHE = Path.home() / '.claude' / 'token-meter' / f'cache-v{CACHE_VERSION}.json'
ADVISOR = 'advisor:'
FIELDS = ('input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens')


def load_cache():
    try:
        cache = json.loads(CACHE.read_text(encoding='utf-8'))
    except (OSError, ValueError):
        cache = None
    if (not isinstance(cache, dict) or cache.get('version') != CACHE_VERSION
            or not all(isinstance(v, dict) for v in cache.get('hours', {}).values())):
        return {'version': CACHE_VERSION, 'files': {}, 'hours': {}}
    return cache


def flat(entry):
    out = [0, 0, 0, 0]
    for counts in entry.values():
        for i in range(4):
            out[i] += counts[i]
    return out


def model_name(model):
    if model.startswith(ADVISOR):
        return f'{model_name(model[len(ADVISOR):])} (advisor)'
    m = re.fullmatch(r'claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?', model)
    if not m:
        return model
    version = m[2] + (f'.{m[3]}' if m[3] else '')
    return f'{m[1].capitalize()} {version}'


def by_model(entries):
    sums = {}
    for entry in entries:
        for model, counts in entry.items():
            acc = sums.setdefault(model, [0, 0, 0, 0])
            for i in range(4):
                acc[i] += counts[i]
    rows = [{'model': m, 'name': model_name(m), 'input': c[0], 'output': c[1], 'cacheWrite': c[2],
             'cacheRead': c[3], 'fresh': c[0] + c[1] + c[2]} for m, c in sums.items()]
    rows = [r for r in rows if r['fresh'] > 0]
    total = sum(r['fresh'] for r in rows)
    for r in rows:
        r['percent'] = round(r['fresh'] / total * 100, 1)
    return sorted(rows, key=lambda r: r['fresh'], reverse=True)


def hour_key(ts):
    when = datetime.fromisoformat(ts.replace('Z', '+00:00')).astimezone()
    return when.strftime('%Y-%m-%dT%H')


def scan(cache):
    for path in ROOT.rglob('*.jsonl'):
        key = str(path)
        size = path.stat().st_size
        seen = cache['files'].get(key, {'offset': 0, 'last_ids': []})
        if size < seen['offset']:
            seen = {'offset': 0, 'last_ids': []}
        if size == seen['offset']:
            cache['files'][key] = seen
            continue
        last_ids = seen['last_ids']
        with path.open('rb') as f:
            f.seek(seen['offset'])
            data = f.read()
        end = data.rfind(b'\n') + 1
        for raw in data[:end].splitlines():
            if b'"usage"' not in raw:
                continue
            try:
                row = json.loads(raw)
            except ValueError:
                continue
            msg = row.get('message') or {}
            usage = msg.get('usage')
            model = msg.get('model') or 'unknown'
            if row.get('type') != 'assistant' or not usage or not row.get('timestamp') or model == '<synthetic>':
                continue
            ident = f"{msg.get('id')}:{row.get('requestId')}"
            if ident in last_ids:
                continue
            last_ids.append(ident)
            hour = cache['hours'].setdefault(hour_key(row['timestamp']), {})
            # The top-level usage covers the main model only; an advisor call is
            # its own iteration, with its own model, counted nowhere else.
            parts = [(model, usage)] + [(ADVISOR + (it.get('model') or 'unknown'), it)
                                        for it in usage.get('iterations') or []
                                        if it.get('type') == 'advisor_message']
            for key, counts in parts:
                bucket = hour.setdefault(key, [0, 0, 0, 0])
                for i, field in enumerate(FIELDS):
                    bucket[i] += int(counts.get(field) or 0)
        cache['files'][key] = {'offset': seen['offset'] + end, 'last_ids': last_ids[-50:]}


def total(buckets):
    out = [0, 0, 0, 0]
    for b in buckets:
        for i in range(4):
            out[i] += b[i]
    return {'input': out[0], 'output': out[1], 'cacheWrite': out[2], 'cacheRead': out[3]}


def main():
    cache = load_cache()
    scan(cache)
    now = datetime.now().astimezone()
    cutoff = (now - timedelta(days=KEEP_DAYS)).strftime('%Y-%m-%dT%H')
    hours = {k: v for k, v in cache['hours'].items() if k >= cutoff}
    cache['hours'] = hours
    CACHE.parent.mkdir(parents=True, exist_ok=True)
    CACHE.write_text(json.dumps(cache), encoding='utf-8')

    def h(delta):
        return (now - timedelta(hours=delta)).strftime('%Y-%m-%dT%H')

    def d(delta):
        return (now - timedelta(days=delta)).strftime('%Y-%m-%d')

    by_day = {}
    for k, v in hours.items():
        by_day.setdefault(k[:10], []).append(v)

    def period(entries):
        return total([flat(e) for e in entries])

    hour_now = [hours.get(h(0), {})]
    today = by_day.get(d(0), [])
    week = [e for day in range(7) for e in by_day.get(d(day), [])]

    window_start = None
    if len(sys.argv) > 1:
        try:
            window_start = datetime.fromisoformat(sys.argv[1].replace('Z', '+00:00')).astimezone()
        except ValueError:
            window_start = None
    # No limit window known: the calendar week, Sunday to Saturday.
    week_start = (now - timedelta(days=now.isoweekday() % 7)).replace(hour=0, minute=0, second=0, microsecond=0)
    if window_start is None:
        window_start = week_start
    # The four whole calendar weeks before this one, for a default budget.
    past_weeks = []
    for w in range(1, 5):
        start = week_start - timedelta(days=7 * w)
        days = [(start + timedelta(days=i)).strftime('%Y-%m-%d') for i in range(7)]
        past_weeks.append(period([e for day in days for e in by_day.get(day, [])]))
    start_key = window_start.strftime('%Y-%m-%dT%H')
    end_key = (window_start + timedelta(days=7)).strftime('%Y-%m-%dT%H')
    window = []
    for i in range(7):
        day = (window_start + timedelta(days=i)).strftime('%Y-%m-%d')
        buckets = [v for k, v in hours.items() if k[:10] == day and start_key <= k < end_key]
        window.append({'date': day, 'weekday': (window_start + timedelta(days=i)).isoweekday() % 7, **period(buckets)})

    result = {
        'at': now.strftime('%H:%M'),
        'hour': period(hour_now),
        'today': period(today),
        'week': period(week),
        'hourly': [{'label': h(i)[11:] + ':00', **period([hours.get(h(i), {})])} for i in range(23, -1, -1)],
        'window': window,
        'past_weeks': past_weeks,
        'today_date': now.strftime('%Y-%m-%d'),
        'daily': [{'label': d(i)[5:], **period(by_day.get(d(i), []))} for i in range(6, -1, -1)],
        'models': {'hour': by_model(hour_now), 'today': by_model(today), 'week': by_model(week)},
    }
    sys.stdout.write(json.dumps(result))


if __name__ == '__main__':
    main()
