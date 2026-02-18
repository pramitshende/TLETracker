from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler
from pathlib import Path
from urllib.parse import urlparse
from functools import partial

PORT = 8000
HOST = "127.0.0.1"

def find_project_root(start_dir: Path) -> Path:
    """
    Walk upward from start_dir to find a directory that contains BOTH:
      - data/ (your TLE files)
      - cesium_app/ (your Cesium site)
    If not found, fall back to any directory that contains data/.
    """
    start_dir = start_dir.resolve()
    candidates = [start_dir] + list(start_dir.parents)

    # Prefer the directory that has BOTH folders
    for d in candidates:
        if (d / "data").is_dir() and (d / "cesium_app").is_dir():
            return d

    # Fallback: directory that has data/
    for d in candidates:
        if (d / "data").is_dir():
            return d

    return start_dir

class AppRedirectHandler(SimpleHTTPRequestHandler):
    """
    Serve static files, but if user hits '/', redirect them to '/cesium_app/'
    (only if that folder exists in the served directory).
    """
    def do_GET(self):
        parsed = urlparse(self.path)
        if parsed.path == "/":
            # If cesium_app exists, redirect root -> /cesium_app/
            root = Path(self.directory)
            if (root / "cesium_app").is_dir():
                self.send_response(302)
                self.send_header("Location", "/cesium_app/")
                self.end_headers()
                return
        return super().do_GET()

if __name__ == "__main__":
    project_root = find_project_root(Path.cwd())

    Handler = partial(AppRedirectHandler, directory=str(project_root))
    httpd = ThreadingHTTPServer((HOST, PORT), Handler)

    print(f"Serving from: {project_root}")
    print(f"Open (auto-redirects): http://{HOST}:{PORT}/")

    if (project_root / "cesium_app").is_dir():
        print(f"Cesium app:            http://{HOST}:{PORT}/cesium_app/")
    else:
        print("WARNING: 'cesium_app/' folder not found in this served directory.")

    if (project_root / "data").is_dir():
        print(f"TLE test:              http://{HOST}:{PORT}/data/starlink.tle")
    else:
        print("WARNING: 'data/' folder not found in this served directory.")

    httpd.serve_forever()
