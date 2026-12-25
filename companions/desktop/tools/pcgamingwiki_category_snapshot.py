"""Save the public PCGamingWiki visual-novel category without sending library data."""

import argparse
import json
from pathlib import Path
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import HTTPRedirectHandler, Request, build_opener

from catalog_coverage import write_json


ENDPOINT = "https://www.pcgamingwiki.com/w/api.php"
CATEGORY = "Category:Visual novel"
MAX_REQUESTS = 6
MAX_BYTES = 256 * 1024


class NoRedirects(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def fetch(output):
    opener = build_opener(NoRedirects())
    params = {"action": "query", "list": "categorymembers", "cmtitle": CATEGORY, "cmnamespace": 0,
              "cmtype": "page", "cmlimit": 500, "format": "json", "formatversion": 2}
    rows = {}
    continuation = {}
    continuation_tokens = set()
    result = {"source": ENDPOINT, "category": CATEGORY, "requests": 0, "status": "request_limit"}
    for request_number in range(MAX_REQUESTS):
        if request_number:
            time.sleep(2)
        result["requests"] += 1
        url = ENDPOINT + "?" + urlencode(params | continuation)
        request = Request(url, headers={"User-Agent": "OmniListDesktopLocalAudit/1.0 (public metadata validation)"})
        try:
            with opener.open(request, timeout=12) as response:
                payload = response.read(MAX_BYTES + 1)
                if len(payload) > MAX_BYTES:
                    raise ValueError("Category response exceeds the byte limit")
                data = json.loads(payload)
        except HTTPError as error:
            result.update(status="http_error", httpStatus=error.code)
            break
        except (URLError, TimeoutError):
            result.update(status="request_unavailable")
            break
        if "error" in data:
            result.update(status="api_error", apiError=data["error"]["code"])
            break
        batch = data["query"]["categorymembers"]
        if len(batch) > 500 or any(row["ns"] != 0 for row in batch):
            raise ValueError("Unexpected category response")
        for row in batch:
            rows[row["pageid"]] = row["title"]
        continuation = data.get("continue", {})
        if not continuation:
            result.update(status="complete")
            break
        if (set(continuation) != {"continue", "cmcontinue"} or continuation["continue"] != "-||"
            or not 0 < len(continuation["cmcontinue"]) <= 2048 or continuation["cmcontinue"] in continuation_tokens):
            raise ValueError("Invalid category continuation")
        continuation_tokens.add(continuation["cmcontinue"])
    result["recordCount"] = len(rows)
    write_json(output, {**result, "records": [{"pageid": key, "title": rows[key]} for key in sorted(rows)]})
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    args.output.resolve().relative_to(Path(__file__).resolve().parents[1] / "artifacts")
    fetch(args.output)
