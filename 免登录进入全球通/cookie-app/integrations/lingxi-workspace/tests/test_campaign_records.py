import unittest
from datetime import datetime
from unittest.mock import patch

from test_workspace import MemoryStore, create_app
from campaign import Campaigns
from campaign_records import CampaignRecords
from engine import Engine
from store import WorkspaceError


class HistoryStore(MemoryStore):
    def document_stream(self, owner, kinds, before=None, account_id="", states=None, seen=None):
        rows = [(kind, doc) for (kind, _, user), doc in self.rows.items()
                if kind in kinds and user == owner and (not states or doc["state"] in states)
                and (not account_id or doc.get("_account") == account_id)]
        def ordering(pair):
            kind, doc = pair
            return datetime.fromisoformat(doc["updatedAt"]), kind, doc["id"]
        for pair in sorted(rows, key=ordering, reverse=True):
            if not before or ordering(pair) < before:
                yield pair

    def task_states(self, owner, identities):
        return {doc["id"]: doc["state"] for doc in self.get_many("task", identities, owner)}


class CampaignRecordTests(unittest.TestCase):
    def setUp(self):
        self.store = HistoryStore()
        self.engine = Engine(self.store, "fixture-key")
        self.reader = CampaignRecords(Campaigns(self.engine), "a")
        with patch("test_workspace.now_iso", return_value="2026-12-22T16:01:00+00:00"):
            for i in range(65):
                tid = f"t-{i:02}"
                self.store.put("task", tid, "a", {"accountId": "fixture", "kind": "burst", "message": "private",
                    "burstResults": [{"output": "19900000000"}]}, account_id="fixture", state="completed")
                self.store.put("campaign_run", f"batch-{i:02}", "a", {"taskIds": [tid],
                    "scheduledAt": "2026-12-22T16:01:00+00:00", "planId": "weekly"})
            for i in range(21):
                self.store.put("notification", f"n-{i:02}", "a", {"title": "合成任务", "content": "private"}, state="submitted")
        for i in range(201):
            self.store.put("task", f"other-{i}", "a", {"accountId": "fixture", "kind": "regular"}, account_id="fixture")
        self.store.put("campaign_run", "other", "b", {"taskIds": ["t-00"]})

    def test_full_pages_with_ties_mixed_types_and_owners(self):
        for view, field, prefix, count in (("runs", "runs", "batch", 65), ("notifications", "notifications", "n", 21), ("history", "tasks", "t", 65)):
            query = {"view": view, "limit": "10", "day": "2026-12-23"}
            if view == "history":
                query["accountId"] = "fixture"
            ids = []
            while True:
                page = self.reader.read(query)
                self.assertNotIn("private", str(page))
                self.assertNotIn("19900000000", str(page))
                if view == "runs":
                    self.assertNotIn("tasks", page["runs"][0])
                ids.extend(d["id"] for d in page[field])
                if not page["nextCursor"]:
                    break
                query["cursor"] = page["nextCursor"]
            self.assertEqual(ids, [f"{prefix}-{i:02}" for i in reversed(range(count))])
        self.assertEqual(self.reader.read({"view": "latest"})["tasks"][0]["id"], "t-64")
        self.assertFalse(self.reader.read({"view": "runs", "day": "2026-12-22"})["runs"])
        self.assertFalse(self.reader.read({"view": "runs", "planId": "not-here"})["runs"])

    def test_detail_owner_and_error_handling(self):
        args = {"view": "run", "kind": "campaign", "runId": "batch-00"}
        task = self.reader.read(args)["run"]["tasks"][0]
        self.assertEqual(task["burstResults"][0]["output"], "199****0000")
        self.assertNotIn("message", task)
        for query in (dict(args, runId="other"), {"view": "runs", "cursor": "!"}, {"view":"bad"},
                      {"view":"runs", "limit":"0"}, {"view":"history"}):
            with self.assertRaises(WorkspaceError):
                self.reader.read(query)
        del self.store.rows[("task", "t-00", "a")]
        self.assertEqual(self.reader.read(args)["run"]["state"], "unknown")

    def test_read_endpoint_summary(self):
        app = create_app({"serviceKey": "fixture-key"}, self.store, self.engine)
        path = "/v1/lingxi/campaign/read"
        client = app.test_client()
        self.assertEqual(client.post(path, json={"view": "summary"}).status_code, 401)
        headers = {"X-Workspace-Service": "fixture-key", "X-Workspace-Owner": "a"}
        data = client.post(path, headers=headers, json={"view": "summary"}).json["data"]
        self.assertTrue(data["pagedHistory"])
        self.assertEqual(data["plans"][0]["planId"], "weekly")
        self.assertEqual(data["runs"] + data["tasks"] + data["notifications"], [])
