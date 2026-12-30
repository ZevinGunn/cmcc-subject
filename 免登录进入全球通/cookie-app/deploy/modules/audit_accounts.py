"""Audit the 16 selected local module accounts without exporting credentials."""
import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import sys
import time
from urllib.error import HTTPError
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parents[2]
MODULE = ROOT / '.workspace/cmcc-modules'


def safe(value):
    text = re.sub(r'1[3-9]\d{9}', lambda m: m[0][:3] + '****' + m[0][-4:], str(value or ''))
    text = re.sub(r'https?://\S+', '<url>', text)
    return re.sub(r'[A-Za-z0-9_+/=-]{40,}', '<redacted>', text)[:240]


def request(path, body=None):
    key = (MODULE / 'gateway.key').read_text().strip()
    req = Request('http://127.0.0.1:5586' + path, headers={
        'X-Module-Key': key, 'Content-Type': 'application/json'},
        data=None if body is None else json.dumps(body).encode())
    try:
        with urlopen(req, timeout=90) as response:
            return response.status, json.load(response)
    except HTTPError as error:
        try:
            return error.code, json.load(error)
        except ValueError:
            return error.code, {}


def selected_accounts():
    status, view = request('/api/lingxi-welfare/status')
    if status != 200 or view.get('running'):
        raise RuntimeError('福利官不可用或有任务正在运行，本次不启动审计')
    selected = set(view['settings']['login_ids'])
    rows = [row for row in view['accounts'] if row['id'] in selected]
    if len(selected) != 16 or len(rows) != 16 or any(row['status'] != 'active' for row in rows):
        raise RuntimeError('当前选择不是 16 个活跃账号，本次不扩展执行范围')
    return rows


def query_account(account, benefits_only=False):
    results = []
    operations = [('member-benefits', '/api/member-benefits/status')]
    if not benefits_only:
        operations.insert(0, ('coupons', '/api/coupons'))
    for operation, path in operations:
        started = time.monotonic()
        try:
            status, data = request(path + '?login_id=' + account['id'])
            results.append({'phone': account['phone_masked'], 'operation': operation, 'http': status,
                            'code': safe(data.get('code')), 'message': safe(data.get('error') or data.get('message')),
                            'fields': sorted(data), 'counts': {k: len(v) for k, v in data.items() if isinstance(v, list)},
                            'product_note': safe(data.get('product_note')),
                            'selection_errors': [safe(benefit['selection_error'])
                                for member in data.get('members', []) for benefit in member.get('benefits', [])
                                if benefit.get('selection_error')],
                            'benefit_unconfirmed': [safe(benefit.get('status_label'))
                                for member in data.get('members', []) for benefit in member.get('benefits', [])
                                if benefit.get('kind') == '礼包' and benefit.get('claimed') is None],
                            'product_status': [{'claim_status': safe(product.get('claim_status')),
                                'catalogue_kind': safe(product.get('catalogue_kind')),
                                'can_claim': product.get('can_claim'), 'message': safe(product.get('message'))}
                                for product in data.get('products', [])],
                            'seconds': round(time.monotonic() - started, 2)})
            if status == 429:
                break
        except Exception as error:
            results.append({'phone': account['phone_masked'], 'operation': operation, 'error': type(error).__name__})
    return results


def welfare_accounts(accounts):
    # Load the same encrypted snapshots without starting another scheduler/server.
    sys.path[:0] = [str(MODULE / '1.0.0-1.2.0'), str(MODULE / 'deps')]
    from core.config import resolve_runtime_paths
    from core.pool import AccountPool
    from core.storage import WorkspaceStorage
    from welfare_client import WorkspaceWelfareClient
    paths = resolve_runtime_paths(data_dir=MODULE / 'data')
    pool = AccountPool(WorkspaceStorage(paths.db_path, key_path=paths.vault_key_path))
    if pool.load_error:
        raise RuntimeError('账号缓存读取失败')
    snapshots = [(row, pool.snapshot(row['id'])) for row in accounts]
    if any(snapshot is None or snapshot.status != 'active' for _, snapshot in snapshots):
        raise RuntimeError('账号快照与当前选择不一致')

    def run(item):
        row, snapshot = item
        steps = []
        started = time.monotonic()
        try:
            result = WorkspaceWelfareClient(snapshot.to_legacy_dict()).run_checkin(
                auto_claim=False, on_step=lambda message: steps.append(safe(message)))
            return {'phone': row['phone_masked'], 'operation': 'welfare-signin',
                    'state': result.get('state'), 'message': safe(result.get('message')),
                    'weeklyDays': result.get('weekly_days'), 'rewardCards': len(result.get('reward_cards') or []),
                    'claimedRewards': len(result.get('claimed_rewards') or []), 'steps': steps,
                    'seconds': round(time.monotonic() - started, 2)}
        except Exception as error:
            return {'phone': row['phone_masked'], 'operation': 'welfare-signin',
                    'code': safe(getattr(error, 'code', type(error).__name__)), 'message': safe(error),
                    'steps': steps, 'seconds': round(time.monotonic() - started, 2)}

    with ThreadPoolExecutor(max_workers=2) as executor:
        for future in as_completed([executor.submit(run, item) for item in snapshots]):
            yield [future.result()]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--welfare', action='store_true', help='执行一次福利官签到，但不领取奖励')
    parser.add_argument('--checkin', action='store_true', help='通过现有服务执行一次每日签到')
    parser.add_argument('--benefits-only', action='store_true', help='仅复查权益查询和部分失败信息')
    parser.add_argument('--phone', help='只复查当前选择中的一个脱敏号码')
    args = parser.parse_args()
    if sum((args.welfare, args.checkin, args.benefits_only)) > 1:
        parser.error('每次只执行一种签到')
    rows = selected_accounts()
    if args.phone:
        rows = [row for row in rows if row['phone_masked'] == args.phone]
        if len(rows) != 1:
            parser.error('脱敏号码必须唯一匹配当前选择中的一个账号')
    directory = ROOT / '.workspace/diagnostics'
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    filename = directory / ('module-audit-' + datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%S%fZ') + '.json')
    results = []
    with filename.open('x', encoding='utf-8') as report:
        os.chmod(filename, 0o600)
        def emit(batch):
            results.extend(batch)
            report.seek(0)
            json.dump(results, report, ensure_ascii=False, indent=2)
            report.truncate()
            report.flush()
            for row in batch:
                print(json.dumps(row, ensure_ascii=False), flush=True)
        print(json.dumps({'selected': len(rows), 'report': str(filename)}, ensure_ascii=False), flush=True)
        if args.welfare:
            for batch in welfare_accounts(rows):
                emit(batch)
        elif args.checkin:
            status, result = request('/api/checkin/run', {'kind': 'signin', 'login_ids': [row['id'] for row in rows]})
            emit([{'operation': 'checkin-start', 'http': status, 'message': safe(result.get('message') or result.get('error'))}])
        else:
            with ThreadPoolExecutor(max_workers=2) as executor:
                for future in as_completed([executor.submit(query_account, row, args.benefits_only) for row in rows]):
                    emit(future.result())


if __name__ == '__main__':
    main()
