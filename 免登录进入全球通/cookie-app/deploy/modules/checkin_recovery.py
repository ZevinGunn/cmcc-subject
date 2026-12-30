"""Separate persisted account membership from permission to run check-in tasks."""
from contextvars import ContextVar

from core.errors import StorageError
from modules.checkin.scheduler import CheckinScheduler


_restoring = ContextVar("restoring_checkin_accounts", default=False)


def recovery_accounts(pool):
    if not _restoring.get():
        return None
    if pool.load_error:
        # An unavailable account store is not an empty directory.
        raise StorageError("共享账号目录暂不可用，已保留签到数据。")
    # The upstream constructor needs IDs only. Never initiate a session lookup
    # or expose an executable account through this path.
    return [{"id": row["id"], "status": "inactive"} for row in pool.list_public()]


class WorkspaceCheckinScheduler(CheckinScheduler):
    def __init__(self, credentials, accounts, **kwargs):
        # The parent purges orphaned tasks, submissions and observations on boot.
        # Use the full directory for that single lookup and the normal eligibility
        # filter for every subsequent manual or scheduled action.
        def startup_accounts():
            marker = _restoring.set(True)
            try:
                return accounts()
            finally:
                _restoring.reset(marker)

        super().__init__(credentials, startup_accounts, **kwargs)
        self.accounts = accounts
