"""
Build the browser-only demo for GitHub Pages into docs/app/.

    python build_pages.py

It copies static/, fills in a generic shop name, rewrites links for static hosting,
and plugs in demo-backend.js, which answers the API in the visitor's browser.
"""
import os
import shutil

BASE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(BASE, "static")
OUT = os.path.join(BASE, "docs", "app")
SHOP, AREA, INITIALS = "Demo Barbers", "Your town", "DB"

INJECT = (f'<script>window.BB_DEMO = true; window.BB_SHOP = "{SHOP}"; window.BB_AREA = "{AREA}";</script>\n'
          '<script src="demo-backend.js"></script>\n<script src="common.js"></script>')


def main():
    if os.path.isdir(OUT):
        shutil.rmtree(OUT)
    os.makedirs(OUT)
    for name in os.listdir(SRC):
        src = os.path.join(SRC, name)
        dst = os.path.join(OUT, name)
        if not name.endswith(".html"):
            shutil.copyfile(src, dst)
            continue
        with open(src, encoding="utf-8") as f:
            html = f.read()
        html = (html.replace("{{SHOP}}", SHOP).replace("{{AREA}}", AREA).replace("{{INITIALS}}", INITIALS)
                .replace("/static/", "")
                .replace('href="/admin"', 'href="admin.html"')
                .replace('href="/"', 'href="index.html"')
                .replace('<script src="common.js"></script>', INJECT))
        assert "{{" not in html and "demo-backend.js" in html, name
        with open(dst, "w", encoding="utf-8") as f:
            f.write(html)
    open(os.path.join(BASE, "docs", ".nojekyll"), "w").close()
    print("Built", OUT)


if __name__ == "__main__":
    main()
