from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler
from pathlib import Path
import os

PORT = 8000

if __name__ == "__main__":
    # Serve from the project root so /data/... works
    project_root = Path(__file__).resolve().parent
    os.chdir(project_root)

    print(f"Serving project at http://localhost:{PORT}")
    print("Your TLEs will be at:")
    print(f"  http://localhost:{PORT}/data/starlink.tle  (etc.)")

    httpd = ThreadingHTTPServer(("localhost", PORT), SimpleHTTPRequestHandler)
    httpd.serve_forever()
