# 让登录浏览器里的 suno.com 换一份新的下载凭证（__session，约 1 小时有效）。
# 登录窗口最小化后网页被冻结，不会自己续；凭证过期就被浏览器丢掉，桥接原来的续期便读不到它。
# 办法：清掉快过期的那份短期凭证再刷新页面，Suno 会按长期登录重新发。长期登录（__client）不动。
# 借用桥接原脚本的 WS 客户端，不输出任何凭证内容。用法：python wake_login.py <桥接脚本目录> [至少剩多少秒]
import base64
import json
import sys
import time
import urllib.request
from urllib.parse import urlparse

sys.path.insert(0, sys.argv[1])
import cdp_cookie as cdp  # noqa: E402

NEED = int(sys.argv[2]) if len(sys.argv) > 2 else 300
END = time.time() + 35


class Page:
    def __init__(self, url):
        self.ws = cdp.WS(url, timeout=6)
        self.next = 0

    def call(self, method, **params):
        self.next += 1
        self.ws.send({"id": self.next, "method": method, "params": params})
        while time.time() < END:
            msg = self.ws.recv()
            if msg.get("id") == self.next:
                return msg.get("result") or {}
        raise RuntimeError("timeout")

    def sessions(self):
        got = self.call("Network.getCookies", urls=["https://suno.com"]).get("cookies", [])
        return [c for c in got if c["name"] == "__session" or c["name"].startswith("__session_")]

    def left(self):
        """桥接会用到的那份 __session 还剩几秒；没有就是 0"""
        best = 0
        for c in self.sessions():
            if c["name"] != "__session":
                continue
            try:
                part = c["value"].split(".")[1]
                exp = json.loads(base64.urlsafe_b64decode(part + "=" * (-len(part) % 4)))["exp"]
                best = max(best, exp - time.time())
            except Exception:  # noqa: BLE001
                pass
        return best


def is_suno(target):
    host = urlparse(target.get("url", "")).hostname or ""
    return target.get("type") == "page" and (host == "suno.com" or host.endswith(".suno.com"))


def pick():
    page = next((t for t in cdp.devtools_targets() if is_suno(t) and t.get("webSocketDebuggerUrl")), None)
    if page:
        return page
    # 浏览器开着但 suno.com 标签页关了：补开一个
    req = urllib.request.Request(f"http://127.0.0.1:{cdp.PORT}/json/new?https://suno.com", method="PUT")
    with urllib.request.urlopen(req, timeout=5) as r:
        return json.loads(r.read().decode("utf-8", "replace"))


def main():
    page = Page(pick()["webSocketDebuggerUrl"])
    if page.left() >= NEED:
        return {"ok": True, "reloaded": False}
    page.call("Page.setWebLifecycleState", state="active")
    for _ in range(2):
        for c in page.sessions():
            page.call("Network.deleteCookies", name=c["name"], domain=c["domain"], path=c.get("path", "/"))
        page.call("Page.reload")
        stop = min(time.time() + 14, END)
        while time.time() < stop:
            time.sleep(0.5)
            if page.left() >= min(NEED, 60):
                return {"ok": True, "reloaded": True}
    return {"ok": False, "reason": "signed-out"}


if __name__ == "__main__":
    try:
        result = main()
    except Exception as e:  # noqa: BLE001
        result = {"ok": False, "reason": type(e).__name__}
    print(json.dumps(result))
