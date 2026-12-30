"""构造最小的 HAR 契约，真实导出文件永远不进入测试路径。"""
import base64
import json
from pathlib import Path
from tempfile import TemporaryDirectory


def _entry(route, data=None, sent=None, encoded=False, code="00000"):
    request = {"url": "https://fixture.invalid/" + route}
    if sent is not None:
        request["postData"] = {"mimeType": "application/json", "text": json.dumps(sent)}
    content = {"text": json.dumps({"code": code, "data": data or {}})}
    if encoded:
        content["text"] = base64.b64encode(content["text"].encode()).decode()
        content["encoding"] = "base64"
    return {"request": request, "response": {"content": content}}


def mock_root(register_cleanup):
    temp = TemporaryDirectory()
    register_cleanup(temp.cleanup)
    sms = {"encryptPhpne": "RNC(fixture-phone)", "encryptTmpId": "RNC(fixture-template)"}
    plan = {"type": "LT_YOUTH", "effectiveMode": "00"}
    samples = {
        "王卡会员开通.har": [
            _entry("retrieveHomePageInfo", {"smsInfos": {"signKcardVip": sms}}, encoded=True),
            _entry("captcha/op/getCaptcha", sent={"phone": sms["encryptPhpne"]}),
            _entry("captcha/op/checkCode"),
            _entry("signAgreementNew", code="0"),
        ],
        "订购王卡会员青春版.har": [
            _entry("KCard/superVip/V3/indexInfo", {
                "encryptedData": sms["encryptPhpne"],
                "enableOrderPackagesInfo": [plan],
            }),
            _entry("captcha/op/tc/getCaptcha", sent={"phone": sms["encryptPhpne"]}),
            _entry("captcha/op/tc/checkCode"),
            _entry("KCard/superVip/V2/orderSuperVip", sent=plan),
        ],
    }
    for name, entries in samples.items():
        Path(temp.name, name).write_text(json.dumps({"log": {"entries": entries}}), encoding="utf-8")
    return temp.name
