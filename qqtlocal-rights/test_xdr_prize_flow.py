import unittest

from backend.qqt_mcyp import (
    _pending_xdr_prizes,
    reconcile_xdr_sign_prizes,
)


class FakeResponse:
    def __init__(self, payload, status_code=200):
        self._payload = payload
        self.status_code = status_code

    def json(self):
        return self._payload


class FakeSession:
    def __init__(self, info_payloads, accept_payloads):
        self.info_payloads = list(info_payloads)
        self.accept_payloads = list(accept_payloads)
        self.accept_requests = []

    def get(self, url, timeout):
        return FakeResponse(self.info_payloads.pop(0))

    def post(self, url, json, headers, timeout):
        self.accept_requests.append({"url": url, "json": json, "headers": headers})
        return FakeResponse(self.accept_payloads.pop(0))


class XdrPrizeFlowTests(unittest.TestCase):
    def test_pending_parser_skips_fake_prize_and_received_prize(self):
        payload = {
            "status": "1",
            "data": {
                "signDates": [
                    {"dayNum": 1, "newPrize": [{"prizeId": 123, "prizeStatus": 0}]},
                    {"dayNum": 2, "newPrize": [{"prizeId": 9999, "prizeStatus": 0}]},
                    {"dayNum": 3, "newPrize": [{"prizeId": 456, "prizeStatus": 1}]},
                ]
            }
        }
        self.assertEqual(_pending_xdr_prizes(payload), [{
            "dayNum": 1,
            "prizeId": 123,
            "prizeName": "未知权益",
            "kind": None,
        }])

    def test_claims_pending_prizes_serially_and_verifies_each_one(self):
        initial = {
            "status": "1",
            "data": {"signDates": [
                {"dayNum": 1, "newPrize": [{"prizeId": 111, "prizeStatus": 0, "prizeName": "A"}]},
                {"dayNum": 2, "newPrize": [{"prizeId": 222, "prizeStatus": 0, "prizeName": "B"}]},
            ]}
        }
        after_first = {
            "status": "1",
            "data": {"signDates": [
                {"dayNum": 1, "newPrize": [{"prizeId": 111, "prizeStatus": 1}]},
                {"dayNum": 2, "newPrize": [{"prizeId": 222, "prizeStatus": 0}]},
            ]}
        }
        after_second = {
            "status": "1",
            "data": {"signDates": [
                {"dayNum": 1, "newPrize": [{"prizeId": 111, "prizeStatus": 1}]},
                {"dayNum": 2, "newPrize": [{"prizeId": 222, "prizeStatus": 1}]},
            ]}
        }
        session = FakeSession(
            [initial, after_first, after_second],
            [{"status": "1"}, {"status": "1"}],
        )
        logs = []
        result = reconcile_xdr_sign_prizes(session, log=logs.append)
        self.assertEqual(result["claimed"], 2)
        self.assertEqual(result["failed"], 0)
        self.assertEqual([item["json"]["prizeId"] for item in session.accept_requests], [111, 222])
        self.assertTrue(all(item["json"]["mark"] is True for item in session.accept_requests))
        self.assertTrue(any("补领并回查成功" in line for line in logs))

    def test_accept_success_but_verification_still_pending_is_failure(self):
        payload = {
            "status": "1",
            "data": {"signDates": [{"dayNum": 7, "newPrize": [{"prizeId": 777, "prizeStatus": 0}]}]}
        }
        session = FakeSession([payload, payload], [{"status": "1"}])
        result = reconcile_xdr_sign_prizes(session, log=lambda _: None)
        self.assertEqual(result["claimed"], 0)
        self.assertEqual(result["failed"], 1)

    def test_accept_success_but_verification_error_is_not_claimed(self):
        initial = {
            "status": "1",
            "data": {"signDates": [{"dayNum": 1, "newPrize": [{"prizeId": 101, "prizeStatus": 0}]}]}
        }
        session = FakeSession(
            [initial, {"status": "0", "msg": "登录已失效"}],
            [{"status": "1"}],
        )
        result = reconcile_xdr_sign_prizes(session, log=lambda _: None)
        self.assertEqual(result["claimed"], 0)
        self.assertEqual(result["failed"], 1)


if __name__ == "__main__":
    unittest.main()
