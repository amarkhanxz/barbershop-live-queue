"""
Render video/proposal.html to an MP4, frame by frame, with headless Edge (or Chrome) + ffmpeg.

    pip install imageio-ffmpeg
    python render_video.py out.mp4 "shop=Your%20Shop&area=Town&imgs=img/generic&mode=proposal"
    python render_video.py stills_dir "...query..." --stills 2,12,30      # quick preview frames as PNG
"""
import base64, json, os, pathlib, socket, struct, subprocess, sys, time, urllib.request

import imageio_ffmpeg

HERE = pathlib.Path(__file__).resolve().parent
BROWSERS = [r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
            r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
            r"C:\Program Files\Google\Chrome\Application\chrome.exe"]
W, H, FPS = 1920, 1080, 25


class CDP:
    def __init__(self, port=9340):
        exe = next(b for b in BROWSERS if os.path.exists(b))
        prof = HERE / ".render-profile"
        self.proc = subprocess.Popen([exe, "--headless=new", f"--remote-debugging-port={port}", f"--user-data-dir={prof}",
                                      "--hide-scrollbars", "--no-first-run", "--disable-gpu", "--allow-file-access-from-files",
                                      f"--window-size={W},{H}", "about:blank"],
                                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        targets = []
        for _ in range(200):
            try:
                targets = [t for t in json.load(urllib.request.urlopen(f"http://127.0.0.1:{port}/json")) if t["type"] == "page"]
                if targets:
                    break
            except Exception:
                pass
            time.sleep(0.2)
        url = targets[0]["webSocketDebuggerUrl"]
        host, path = url[5:].split("/", 1)
        h, p = host.split(":")
        self.s = socket.create_connection((h, int(p)))
        self.s.send((f"GET /{path} HTTP/1.1\r\nHost: {host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                     "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n").encode())
        buf = b""
        while b"\r\n\r\n" not in buf:
            buf += self.s.recv(1)
        self.mid = 0

    def _send(self, obj):
        data = json.dumps(obj).encode()
        hdr = bytearray([0x81]); n = len(data)
        if n < 126: hdr.append(0x80 | n)
        elif n < 65536: hdr.append(0x80 | 126); hdr += struct.pack(">H", n)
        else: hdr.append(0x80 | 127); hdr += struct.pack(">Q", n)
        self.s.sendall(bytes(hdr) + b"\0\0\0\0" + data)

    def _recvn(self, n):
        b = b""
        while len(b) < n:
            b += self.s.recv(n - len(b))
        return b

    def _recv(self):
        msg = b""
        while True:
            b1, b2 = self._recvn(2); n = b2 & 0x7F
            if n == 126: n = struct.unpack(">H", self._recvn(2))[0]
            elif n == 127: n = struct.unpack(">Q", self._recvn(8))[0]
            msg += self._recvn(n)
            if b1 & 0x80:
                return json.loads(msg)

    def call(self, method, **params):
        self.mid += 1
        self._send({"id": self.mid, "method": method, "params": params})
        while True:
            r = self._recv()
            if r.get("id") == self.mid:
                return r.get("result", r)

    def js(self, expr):
        return self.call("Runtime.evaluate", expression=expr, awaitPromise=True, returnByValue=True).get("result", {}).get("value")

    def close(self):
        self.proc.kill()


def main():
    out, query = sys.argv[1], sys.argv[2]
    stills = None
    if "--stills" in sys.argv:
        stills = [float(x) for x in sys.argv[sys.argv.index("--stills") + 1].split(",")]
    b = CDP()
    try:
        b.call("Page.enable")
        b.call("Emulation.setDeviceMetricsOverride", width=W, height=H, deviceScaleFactor=1, mobile=False)
        b.call("Page.navigate", url=(HERE / "proposal.html").as_uri() + "?" + query)
        for _ in range(150):
            if b.js("window.READY === true"):
                break
            time.sleep(0.2)
        total = b.js("window.TOTAL")
        if stills:
            os.makedirs(out, exist_ok=True)
            for t in stills:
                b.js(f"render({t})")
                png = base64.b64decode(b.call("Page.captureScreenshot", format="png")["data"])
                (pathlib.Path(out) / f"t{t:05.1f}.png").write_bytes(png)
            print("stills saved to", out)
            return
        frames = int(total * FPS)
        ff = subprocess.Popen([imageio_ffmpeg.get_ffmpeg_exe(), "-y", "-loglevel", "error", "-f", "image2pipe",
                               "-framerate", str(FPS), "-c:v", "mjpeg", "-i", "-",
                               "-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=44100",
                               "-shortest", "-c:v", "libx264", "-preset", "medium", "-crf", "20", "-pix_fmt", "yuv420p",
                               "-c:a", "aac", "-b:a", "64k", "-movflags", "+faststart", out], stdin=subprocess.PIPE)
        t0 = time.time()
        for i in range(frames):
            b.js(f"render({i / FPS})")
            jpg = base64.b64decode(b.call("Page.captureScreenshot", format="jpeg", quality=92)["data"])
            ff.stdin.write(jpg)
            if i % (FPS * 10) == 0:
                print(f"  {i / FPS:5.1f}s / {total:.0f}s  ({time.time() - t0:.0f}s elapsed)", flush=True)
        ff.stdin.close()
        ff.wait()
        print("saved", out, f"{os.path.getsize(out) / 1e6:.1f} MB")
    finally:
        b.close()


if __name__ == "__main__":
    main()
