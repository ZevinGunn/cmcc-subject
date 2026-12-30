"""最小协议传输适配；不加载上游全量应用、插件或调度器。"""
from curl_cffi import requests, CurlHttpVersion
from curl_cffi.requests.exceptions import RequestException
