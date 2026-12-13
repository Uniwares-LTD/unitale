# The Manager revision 29 `guard` code node, frozen for the exchange differential test (#64).
# Package 0.4.0 removes the node; this copy must not change.
ACTIONS = ["read_document","index","begin_work","retain_original","save_revision","request_human","record_assessment","reconcile_work","record_acceptance","complete","story-planner","manuscript","art-director","page-composer","image-executor","quality-reviewer","wait","pause"]
SERVICES = ["story-planner","manuscript","art-director","page-composer","image-executor","quality-reviewer"]
import json, hashlib
class Reject(Exception):
    # A model mistake: the request is not sent, and the model reads the note next turn.
    pass
class Pause(Exception):
    def __init__(self, reason, code):
        self.reason, self.code = reason, code
def canonical(value):
    import math
    from decimal import Decimal
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, str):
        return json.dumps(value, ensure_ascii=False)
    if isinstance(value, (int, float)):
        number = float(value)
        if not math.isfinite(number):
            raise Reject("request_json holds a non-finite number; use ordinary JSON numbers.")
        if number == 0:
            return "0"
        negative = "-" if number < 0 else ""
        absolute = abs(number)
        decimal = Decimal(repr(absolute))
        if 1e-6 <= absolute < 1e21:
            text = format(decimal, "f")
            return negative + (text.rstrip("0").rstrip(".") if "." in text else text)
        digits = format(decimal.normalize(), "e").split("e")
        exponent = int(digits[1])
        return negative + digits[0] + "e" + ("+" if exponent >= 0 else "-") + str(abs(exponent))
    if isinstance(value, list):
        return "[" + ",".join(canonical(x) for x in value) + "]"
    if isinstance(value, dict):
        keys = sorted(value, key=lambda key: key.encode("utf-16-be"))
        return "{" + ",".join(canonical(key) + ":" + canonical(value[key]) for key in keys) + "}"
    raise ValueError("Unsupported JSON value")
def digest(v):
    return hashlib.sha256(canonical(v).encode("utf-8")).hexdigest()
def tuples(rows):
    if not isinstance(rows, list) or not all(isinstance(s, dict) and all(isinstance(s.get(k), str) for k in ("artifactId", "revisionId", "contentHash")) for s in rows):
        raise Reject("sources must be a list of {artifactId, revisionId, contentHash} objects.")
    return [{k: s[k] for k in ("artifactId", "revisionId", "contentHash")} for s in rows]
def emit(c, action, request, paid, request_hash, reason, wait_form="", code=""):
    pending_request = request["childRequest"] if action == "begin_work" and request.get("action") == "register" else request
    items = pending_request.get("items", [])
    if not isinstance(items, list) or not all(isinstance(i, dict) and isinstance(i.get("itemId"), str) for i in items):
        raise Reject("items must be a list of objects, each with a string itemId.")
    pending = {"action": action, "callId": pending_request.get("callId"), "invocationId": pending_request.get("invocationId"), "requestHash": request_hash, "reason": reason, "sources": tuples(pending_request.get("sources", [])), "itemIds": [i["itemId"] for i in items], "mutationKey": request.get("mutationKey")}
    checkpoint = {"expectedVersion": c["checkpointVersion"], "fence": c["fence"], "state": {**c["checkpoint"], "pending": pending}}
    if len(canonical(checkpoint).encode("utf-8")) > 65536:
        if action in ("pause", "rejected"):
            raise ValueError("Checkpoint capacity exceeded")
        raise Reject("This request does not fit the checkpoint. Cite fewer sources or items in one request.")
    references = request.get("references", [])
    return {"action": action, "request": canonical(request), "checkpoint": canonical(checkpoint), "paid": "yes" if paid else "no", "dispatchChild": "dispatch" if action in SERVICES else "skip", "dispatch": canonical({"action": "dispatch", "callId": request.get("callId"), "requestHash": request_hash, "fence": c["fence"], "aiModeProtocol": 1}), "sources": canonical({"sources": tuples(request.get("sources", [])), "references": references if isinstance(references, list) else []}), "reason": reason, "waitForm": wait_form, "code": code}
def fresh(context):
    c = json.loads(context)
    if not isinstance(c.get("checkpoint"), dict):
        c["checkpoint"] = {}
    return c
def refused_count(c, action):
    return sum(x.get("count", 0) for x in c["checkpoint"].get("refusals") or [] if isinstance(x, dict) and x.get("action") == action)
def paused(context, reason, code):
    # The Run is ending: a continued Run may read, retry and count again.
    c = fresh(context)
    state = c["checkpoint"]
    previous = state.get("lastResult") or {}
    if previous.get("unchanged") is True:
        state["lastResult"] = {**previous, "unchanged": False}
    if state.get("refusals"):
        state["refusals"] = []
    if state.get("idle"):
        state["idle"] = 0
    return emit(c, "pause", {}, False, digest({}), reason, "", code)
def main(context, decision=None, carry="", carried=None):
    # Only one of the two ran this turn: a non-empty carry means the carried branch did.
    if carry and carried is not None:
        decision = carried
    d = decision if isinstance(decision, dict) else json.loads(decision)
    if not isinstance(d, dict):
        d = {}
    reason = d.get("reason") if isinstance(d.get("reason"), str) else ""
    # A lone surrogate cannot be encoded; keep the reason storable.
    reason = reason.encode("utf-8", "replace").decode("utf-8")
    try:
        try:
            return plan(fresh(context), d, reason, carry)
        except (KeyError, TypeError, AttributeError, IndexError, OverflowError, RecursionError, UnicodeError) as error:
            raise Reject("The request is malformed (" + type(error).__name__ + ": " + str(error)[:120] + "). Check every field against its documented shape.")
    except Pause as stop:
        return paused(context, stop.reason, stop.code)
    except Reject as error:
        note = str(error)[:600]
        c = fresh(context)
        action = d.get("action") if isinstance(d.get("action"), str) else "unknown"
        request_hash = digest(["rejected", action, d.get("request_json").encode("utf-8", "replace").decode("utf-8") if isinstance(d.get("request_json"), str) else ""])
        last = c["checkpoint"].get("lastResult") or {}
        if last.get("refused") is True and last.get("action") == action and last.get("requestHash") == request_hash:
            return paused(context, "The booklet manager repeated a " + action + " request that had just been refused: " + note + " Continue the booklet to try again.", "app_refused")
        if refused_count(c, action) >= 2:
            return paused(context, "The booklet manager's " + action + " requests were refused three times; the last reason: " + note + " Continue the booklet to try again.", "app_refused")
        return emit(c, "rejected", {"action": action}, False, request_hash, note)
def plan(c, d, reason, carry):
    state = c["checkpoint"]
    action = d.get("action")
    if action not in ACTIONS:
        raise Reject("Unsupported action; choose one of the allowed actions.")
    raw = d.get("request_json")
    try:
        request = json.loads(raw) if isinstance(raw, str) and raw.strip() else None
    except ValueError:
        request = None
    if action in ("pause", "wait") and not isinstance(request, dict):
        request = {}
    if not isinstance(request, dict):
        raise Reject("request_json must be one JSON object holding this action's arguments.")
    def private(v):
        if isinstance(v, dict):
            return any(k in ("runContext", "credentials", "authorization") or private(x) for k, x in v.items())
        return isinstance(v, list) and any(private(x) for x in v)
    if private(request):
        raise ValueError("Model cannot supply private bindings")
    if action == "pause":
        raise Pause(reason or "The booklet manager paused without giving a reason. Continue the booklet to carry on.", "paused")
    previous = state.get("lastResult") or {}
    journal = [x for x in state.get("journal") or [] if isinstance(x, dict)]
    if type(state.get("idle")) is int and state["idle"] >= 8:
        # Eight turns of reads and refusals with nothing saved: stop paying to loop (#64, run 1afb2236).
        raise Pause("The booklet manager made no progress in " + str(state["idle"]) + " steps (last: " + ", ".join(str(x.get("action")) + " " + str(x.get("outcome")) for x in journal[-4:]) + "). Continue the booklet to try again.", "loop_guard")
    if (action == "read_document" and previous.get("unchanged") is True and previous.get("kind") == request.get("kind")
        and previous.get("id") == request.get("id") and not request.get("cursor")
        and previous.get("path", []) == [] and previous.get("offset", 0) == 0):
        # A third identical read: pause with a readable reason instead of looping (#64, run 68a9db9e).
        raise Pause("The booklet manager kept re-reading an unchanged " + str(previous.get("kind")) + " document instead of choosing its next step. Continue the booklet to try again.", "loop_guard")
    if action in SERVICES and not (action == "image-executor" and request.get("operation") == "prepare"):
        usage = c.get("usage") or {}
        if not (usage.get("canDispatchImage", usage.get("canDispatch")) if action == "image-executor" else usage.get("canDispatch")):
            # Manager turns outlive the specialist budget (#64): pause rather than fail the Run.
            raise Pause("The app cannot run " + action + " work for this booklet now" + (" (" + str(usage["reason"]) + ")" if usage.get("reason") else "") + ": its " + ("image" if action == "image-executor" else "text") + " calls, spending, limits or AI mode do not allow it. Continue the booklet once that changes.", "usage_gate")
    if action == "index" and c.get("indexComplete") is True and isinstance(c.get("index"), list):
        known = {s.get("id"): {a.get("id") for a in s.get("artifacts") or []} for s in c["index"] if isinstance(s, dict)}
        subjects, artifacts = request.get("subjects") or [], request.get("artifacts") or []
        if (subjects or artifacts) and all(isinstance(s, dict) and s.get("id") in known for s in subjects) and all(isinstance(a, dict) and a.get("artifactId") in known.get(a.get("subjectId"), ()) for a in artifacts):
            raise Reject("Everything in this index request is already indexed (see context.index). Do not index it again; choose the next step.")
    carried = False
    if action in SERVICES and isinstance(carry, str) and carry.strip():
        carried = json.loads(carry).get("callId") == request.get("callId")
    work = next((w for w in c["work"] if w.get("callId") == request.get("callId")), None) if action in SERVICES else None
    if action in SERVICES and not work:
        # New specialist work is registered by the workflow, not the model: the app
        # completes source content and computes the hash; the next turn dispatches it.
        registration = request.pop("registration", None) or {}
        targets = registration.get("targets") if isinstance(registration, dict) else None
        if action == "quality-reviewer" and not targets:
            # A review is registered for exactly the artifacts it inspects.
            targets = sorted({t for i in request.get("items", []) for t in (i.get("input") or {}).get("targetIds", []) if isinstance(t, str)})
        if not isinstance(targets, list) or not targets:
            raise Reject("New specialist work needs registration.targets: the artifact IDs this work is for.")
        request = {"action": "register", "childRequest": request, "targets": targets, "fence": c["fence"],
            **{k: registration[k] for k in ("retryOf", "correction") if registration.get(k)}}
        action = "begin_work"
    elif action in SERVICES and not carried:
        # The model chose work that already exists. Only registered, undispatched work can run:
        # recall the app-completed request instead of trusting a copy; the next turn dispatches it.
        if work.get("status") != "registered" or work.get("service") not in (None, action):
            raise Reject("Work " + str(request.get("callId")) + " already exists with status " + str(work.get("status")) + ". Only registered, undispatched work can be dispatched: use a new callId for new work, retry failed retryable work with registration.retryOf, or reconcile_work/read its document.")
        exact = False
        if all(isinstance(s, dict) and "content" in s for s in request.get("sources", [])):
            probe = {k: v for k, v in request.items() if k != "registration"}
            probe["references"] = [{k: v for k, v in ref.items() if k not in ("nativeFileId", "url")} for ref in probe.get("references", [])]
            exact = digest(probe) == work.get("requestHash")
        if exact:
            request.pop("registration", None)
        else:
            request = {"action": "recall", "callId": request["callId"], "fence": c["fence"]}
            action = "begin_work"
    elif action in SERVICES:
        request.pop("registration", None)
    for name in {action, d.get("action")}:
        if refused_count(c, name) >= 3:
            # Refused three times with different arguments: guessing further only pays to loop (#64, run d8649a28).
            notes = [str(x.get("note", "")) for x in state.get("refusals") or [] if isinstance(x, dict) and x.get("action") == name]
            raise Pause("The booklet manager's " + name + " requests were refused three times; the last reason: " + (notes[-1] if notes else "")[:600] + " Continue the booklet to try again.", "app_refused")
    if action == "begin_work" and request.get("action") == "register":
        # The app derives the hash from the completed payload; a model value is never trusted.
        request.pop("requestHash", None)
    if action == "request_human":
        turn = request.get("turn")
        parts = turn.get("parts") if isinstance(turn, dict) else None
        if (not isinstance(parts, list) or type(turn.get("version")) is not int or turn["version"] != 1
            or not all(isinstance(part, dict) for part in parts)
            or sum(part.get("type") in ("question", "styles", "approval") for part in parts) != 1):
            raise Reject("Human Input requires turn {version:1, parts:[...]} with exactly one question, styles or approval part.")
        if request.get("presentation") != {"version": 1, "cards": []}:
            raise Reject('request_human.presentation must be exactly {"version":1,"cards":[]}: the app derives conversational fallback cards.')
    if action == "begin_work" and request.get("action") == "register":
        child = request.get("childRequest")
        if not isinstance(child, dict) or child.get("contractVersion") != 2 or child.get("service") not in SERVICES:
            raise Reject("Complete child request required for registration: contractVersion 2 and a known service.")
    def trusted_pass(row):
        return row.get("disposition") == "pass" and row.get("complete") is True and row.get("policyBinding") == c["policyBinding"] and row.get("reviewerBinding") == c["reviewerBinding"]
    def passed(mode, target_hash, rows):
        return any(a.get("mode") == mode and a.get("targetHash") == target_hash and trusted_pass(a) for a in rows)
    def whole_book_pass(revision_id):
        review = c.get("manifestReview") or {}
        required = review.get("required", {})
        covered = review.get("covered", {})
        return review.get("manifestRevisionId") == revision_id and review.get("policyBinding") == c["policyBinding"] and review.get("reviewerBinding") == c["reviewerBinding"] and required.get("pages", 0) > 0 and all(covered.get(k, -1) == required.get(k) for k in ("pages", "originals", "comparisons"))
    if action in SERVICES:
        if request.get("service") != action or request.get("contractVersion") != 2:
            raise Reject("Child service/version mismatch: service must equal the chosen action and contractVersion must be 2.")
        for source in request.get("sources", []):
            if digest(source["content"]) != source["contentHash"]:
                raise ValueError("Modified source content")
        paid = not (action == "image-executor" and request.get("operation") == "prepare")
        # Transient transport handles do not change meaningful request identity.
        meaningful = dict(request)
        meaningful["references"] = [{k: v for k, v in ref.items() if k not in ("nativeFileId", "url")} for ref in request.get("references", [])]
        request_hash = digest(meaningful)
        if work.get("status") != "registered" or work.get("requestHash") != request_hash:
            if carried:
                raise ValueError("Unregistered/changed/already dispatched or unknown work; reconcile before replay")
            raise Reject("Work " + str(request.get("callId")) + " is unregistered, changed, already dispatched or unknown; reconcile_work or read its document before any replay.")
        if work.get("dispatchReady") is False:
            raise Reject("Retry backoff pending; preserve this call and use wait {callId} until retryNotBefore.")
        if c.get("cancelled") or c.get("leaseHeld"):
            raise Reject("Child dispatch currently blocked: the booklet is cancelled or another holder has the lease. Pause.")
        if paid:
            allowed = c["usage"].get("canDispatchImage", c["usage"].get("canDispatch")) if action == "image-executor" else c["usage"].get("canDispatch")
            if not allowed:
                raise Reject("Paid dispatch currently blocked. Pause.")
            correction = work.get("correction")
            if correction:
                chain = next((x for x in c["corrections"] if x.get("rootId") == correction.get("rootId") and x.get("family") == correction.get("family")), None)
                default_limit = 1 if correction["family"] == "image" else 3
                if not chain or chain["used"] >= min(chain["limit"], default_limit):
                    raise Reject("Durable correction allowance exhausted for this target. Do not correct it again; pause or ask the creator.")
                # Registration already verified confirmed findings against immutable baselines.
                # The bounded assessment preview is not an authorization list.
        if action == "image-executor" and request.get("operation") == "generate":
            for item in request["items"]:
                prepared = item["input"]["prepared"]
                if not prepared.get("callId") or prepared["callId"] == request.get("callId"):
                    raise Reject("Generate requires a distinct callId from its retained Prepare.")
                if digest({k: v for k, v in prepared.items() if k != "requestHash"}) != prepared["requestHash"] or not passed("image_request", prepared["requestHash"], rows=[work.get("preflight") or {}]):
                    raise Reject("Exact independent preflight pass required: record a passing image_request review of this prepared request before Generate.")
    else:
        paid = False
        request_hash = digest({k: v for k, v in request.items() if k != "fence"})
    if action == "record_acceptance":
        manifest = c.get("manifestReview") or {}
        modes = ("image", "correction") if request.get("assetIds") else ("text", "specification", "correction")
        review = c.get("acceptanceReview") or {}
        if manifest.get("manifestRevisionId") == request.get("revisionId"):
            accepted = whole_book_pass(request.get("revisionId")) and manifest.get("manifestHash") == request.get("contentHash")
        else:
            accepted = trusted_pass(review) and review.get("mode") in modes and review.get("revisionId") == request.get("revisionId") and review.get("contentHash") == request.get("contentHash") and bool(request.get("targetIds")) and set(request["targetIds"]).issubset(review.get("targetIds", [])) and set(request.get("assetIds", [])) == set(review.get("assetIds", []))
        if not accepted:
            raise Reject("Review exact artifact before acceptance: context.acceptanceReview must show a complete pass for this revisionId and contentHash. It appears on the turn after you record that revision's assessment or read that revision (read_document {kind:\"revision\",id}); then copy revisionId, contentHash and assetIds from it.")
    if action == "complete":
        if not whole_book_pass(request.get("manifestRevisionId")):
            raise Reject("Whole-book selected-revision actual-page/continuity coverage incomplete: context.manifestReview must cover every page, original and comparison of this manifest before complete.")
    again = next((x for x in state.get("refusals") or []
        if isinstance(x, dict) and x.get("action") == action and x.get("requestHash") == request_hash), None)
    if again and again.get("count", 0) >= 2:
        # Refused twice already, with reads in between: pause instead of paying to loop (#64, run b05be7a0).
        raise Pause("The app refused the same " + action + " request " + str(again["count"]) + " times: " + str(again.get("note", ""))[:600] + " Continue the booklet to try again.", "app_refused")
    last = state.get("lastResult") or {}
    if last.get("refused") is True and last.get("action") == action and last.get("requestHash") == request_hash and last.get("requestKeys", sorted(request)) == sorted(request):
        # The same request straight after its refusal: stop instead of failing the Run.
        raise Pause("The booklet manager repeated a " + action + " request that had just been refused: " + str(last.get("note", ""))[:600] + " Continue the booklet to try again.", "app_refused")
    wait_form = ""
    if action == "wait":
        work = next((w for w in c["work"] if w.get("callId") == request.get("callId")), None)
        if set(request) != {"callId"} or not work or work.get("status") != "registered" or not work.get("retryNotBefore"):
            raise Reject("Wait requires {callId} of an owned registered retry with stored eligibility; otherwise pause.")
        wait_form = "Booklet retry wait " + digest(["booklet-retry-wait", request["callId"]])
        if previous.get("unchanged") is True:
            state["lastResult"] = {**previous, "unchanged": False}
        if state.get("refusals"):
            state["refusals"] = []
    return emit(c, action, request, paid, request_hash, reason, wait_form)
