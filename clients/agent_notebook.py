"""Use your Agent Notebook from Python. Standard library only. Start the app first.

    import agent_notebook as nb
    print(nb.run("my-first-notebook", inputs={"c1": "a fox who paints"}))
"""
import base64
import json
import os
import pathlib
import urllib.error
import urllib.request

_web = urllib.request.build_opener(urllib.request.ProxyHandler({}))  # localhost never goes through a proxy


def _call(path, body=None):
    home = os.environ.get("AGENT_NOTEBOOK_CONFIG") or pathlib.Path.home() / ".agent-notebook"
    try:
        app = json.loads((pathlib.Path(home) / "server.json").read_text())
    except FileNotFoundError:
        raise RuntimeError("Start Agent Notebook first.") from None
    req = urllib.request.Request(
        f"{app['url']}/api/v1/{path}",
        data=None if body is None else json.dumps(body).encode(),
        headers={"x-notebook-token": app["token"], "content-type": "application/json"},
    )
    try:
        with _web.open(req) as res:
            return json.load(res)
    except urllib.error.HTTPError as e:
        raise RuntimeError(json.load(e).get("error", e.reason)) from None
    except urllib.error.URLError:
        raise RuntimeError("Start Agent Notebook first.") from None


def notebooks():
    """Every notebook and its steps."""
    return _call("notebooks")["notebooks"]


def run(notebook, cell=None, inputs=None, files=None, fresh=False, full=False):
    """Run a notebook (or one step). Returns {step: answer}; full=True returns pictures, sound and cost too.

    inputs: {step: extra words}. files: {step: [paths]}. Both are used for this run only.
    """
    sent = {
        step: [{"name": pathlib.Path(p).name, "data": base64.b64encode(pathlib.Path(p).read_bytes()).decode()} for p in paths]
        for step, paths in (files or {}).items()
    }
    result = _call("run", {"notebook": notebook, "cell": cell, "inputs": inputs or {}, "files": sent, "fresh": fresh})
    if full:
        return result
    if result["errors"]:
        raise RuntimeError("; ".join(f"{step}: {why}" for step, why in result["errors"].items()))
    return {step: out.get("text", "") for step, out in result["outputs"].items()}


def search(notebook, cell, query, k=5):
    """Closest pieces in a search step you have already run."""
    return _call("search", {"notebook": notebook, "cell": cell, "query": query, "k": k})["results"]


def embed(texts, provider=None, model=None):
    """Vectors for a list of texts. Without a provider it uses the free word search."""
    return _call("embed", {"texts": texts, "provider": provider, "model": model})["vectors"]
