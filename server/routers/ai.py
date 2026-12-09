"""Authenticated, owner-scoped proxy to the loopback AI API."""

from datetime import datetime, timezone
import logging
import time
from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import Response
import httpx
from pydantic import BaseModel, Field, ValidationError

from gateway_config import settings
from gateway_dependencies import AuthenticatedUser, _permission_allowed, internal_ai_key, is_administrator, require_user, supabase_admin
from uuid import UUID
from services.staffing_context import build_staffing_context
from services.import_staffing_context import build_import_staffing_context
from routers.staffing import DraftStaffingRequest


logger = logging.getLogger("eflow.ai")
router = APIRouter(prefix="/controlpanelEflow/api/ai", tags=["ai"])


class ChatMessage(BaseModel):
    role: str = Field(pattern="^(system|user|assistant)$")
    content: str = Field(min_length=1, max_length=500_000)


class WorkspaceDecompositionRequest(BaseModel):
    schemaVersion: int = Field(ge=1, le=1)
    projectId: UUID
    sourceText: str = Field(min_length=1, max_length=500_000)
    context: dict[str, Any] = Field(default_factory=dict)


class ChatRequest(BaseModel):
    model: str = Field(min_length=1, max_length=200)
    messages: list[ChatMessage] = Field(min_length=1, max_length=200)
    stream: bool = False
    request_id: str | None = Field(default=None, min_length=1, max_length=100)
    workspace_decomposition: WorkspaceDecompositionRequest | None = None
    workspace_staffing: dict[str, Any] | None = None
    pdf_table_enrichment: dict[str, Any] | None = None
    pdf_office_extraction: dict[str, Any] | None = None


def checked_chat_payload(payload: ChatRequest, user: AuthenticatedUser) -> dict:
    body = payload.model_dump(mode="json", exclude_none=True)
    if sum(body.get(mode) is not None for mode in ('workspace_decomposition', 'workspace_staffing', 'pdf_table_enrichment', 'pdf_office_extraction')) > 1:
        raise HTTPException(422, 'Choose one AI operation.')
    if payload.workspace_staffing is not None:
        if payload.workspace_decomposition is not None:
            raise HTTPException(422, 'Choose one AI operation.')
        try:
            task_id = str(UUID(str(payload.workspace_staffing.get('taskId', ''))))
        except ValueError:
            raise HTTPException(422, 'A valid task is required.')
        auto_assign = payload.workspace_staffing.get('autoAssign') is True
        if payload.workspace_staffing.get('projectId'):
            try:
                project_id = str(UUID(str(payload.workspace_staffing['projectId'])))
                draft_data = payload.workspace_staffing.get('draftTask', {})
                if not isinstance(draft_data, dict):
                    raise ValueError('Invalid draft task')
                draft = DraftStaffingRequest.model_validate({**draft_data, 'plannedAssignments': payload.workspace_staffing.get('plannedAssignments', [])})
            except (ValueError, ValidationError):
                raise HTTPException(422, 'Choose a valid project and draft task for staffing.')
            context = build_import_staffing_context(project_id, draft.model_dump(), user)
            auto_assign = True
        else:
            context = build_staffing_context(task_id, user, auto_assign=True) if auto_assign else build_staffing_context(task_id, user)
        if not context['candidates']:
            raise HTTPException(409, 'No eligible people are available for this Office yet. Check invitations and current project membership.')
        body['workspace_staffing'] = {'schemaVersion': 1, 'taskId': task_id, 'context': context}
        if auto_assign:
            body['model'] = 'qwen3.5:4b'
            body['workspace_staffing']['autoAssign'] = True
        body['messages'] = [{'role': 'user', 'content': 'Recommend eligible Office staff from confirmed professional context.'}]
        return body
    request = payload.workspace_decomposition
    if request is None:
        return body
    if is_administrator(user.role) or not user.org_id:
        raise HTTPException(status_code=403, detail="Only an authorized active office account can decompose project work.")
    if user.role != "head" and not _permission_allowed(user, "projects.create"):
        raise HTTPException(status_code=403, detail="The projects.create capability is required to decompose project work.")
    project = supabase_admin.table("projects").select("id,org_id,title,description,scope,start_date,target_date,funding_not_required,status,created_by,owner_id,project_lead_id,source_collaboration_draft_id").eq("id", str(request.projectId)).maybe_single().execute().data
    if not project or str(project["org_id"]) != user.org_id or project["status"] in ("completed", "archived"):
        raise HTTPException(status_code=403, detail="Choose an open project belonging to your Office.")
    if user.role != "head":
        is_owner = user.id in {
            str(project.get("created_by") or ""),
            str(project.get("owner_id") or ""),
            str(project.get("project_lead_id") or ""),
        }
        if not is_owner or project.get("source_collaboration_draft_id"):
            raise HTTPException(status_code=403, detail="You can only decompose open projects that you created or lead.")
    groups = supabase_admin.table("project_groups").select("id,title").eq("project_id", str(request.projectId)).order("position").execute().data or []
    tasks = supabase_admin.table("tasks").select("id,title,description,group_id").eq("linked_project_id", str(request.projectId)).is_("deleted_at", "null").limit(300).execute().data or []
    offices = supabase_admin.table("organizations").select("id,name,slug").execute().data or []
    receipts = supabase_admin.table("project_import_batches").select("review").eq("project_id", str(request.projectId)).order("created_at", desc=True).limit(5).execute().data or []
    responsibilities = []
    for receipt in receipts:
        review = receipt.get("review")
        proposals = review.get("offices") if isinstance(review, dict) else None
        if isinstance(proposals, list):
            responsibilities.extend(office for office in proposals if isinstance(office, dict))
    # Actual project state replaces caller-supplied context. No PDS or personnel
    # records are sent to the model and no service-role writes occur here.
    caller_ctx = request.context if isinstance(request.context, dict) else {}
    body["workspace_decomposition"]["context"] = {
        "title": project["title"], "description": project.get("description", ""),
        "scope": project.get("scope", ""),
        "fundingNotRequired": bool(project.get("funding_not_required")),
        **({"scheduleStart": caller_ctx["scheduleStart"]} if isinstance(caller_ctx.get("scheduleStart"), str) else {}),
        **({"sourceFormat": "pdf", "addSubtasks": caller_ctx.get("addSubtasks") is not False}
           if caller_ctx.get("sourceFormat") == "pdf" else {}),
        "startDate": project.get("start_date"), "targetDate": project.get("target_date"),
        "groups": groups, "existingTasks": tasks, "knownOffices": offices, "officeResponsibilities": responsibilities,
    }
    return body


def _internal_headers(user: AuthenticatedUser) -> dict[str, str]:
    try:
        internal_key = internal_ai_key.get()
    except Exception as exc:
        logger.exception("Internal AI key is unavailable")
        raise HTTPException(status_code=503, detail="AI gateway is not configured.") from exc
    return {
        "Authorization": f"Bearer {internal_key}",
        "X-eFlow-User-Id": user.id,
    }


async def _proxy(
    method: str,
    path: str,
    user: AuthenticatedUser,
    *,
    payload: dict[str, Any] | None = None,
    timeout_seconds: float = 30,
    session_token: str | None = None,
    offline_detail: str = "The local AI service is offline.",
) -> Response:
    try:
        async with httpx.AsyncClient(
            timeout=httpx.Timeout(timeout_seconds, connect=10.0),
        ) as client:
            upstream = await client.request(
                method,
                f"{settings.internal_ai_base_url}/{path.lstrip('/')}",
                json=payload,
                headers={**_internal_headers(user), **({'X-eFlow-Session': session_token} if session_token else {})},
            )
    except httpx.ConnectError as exc:
        raise HTTPException(status_code=503, detail=offline_detail) from exc
    except httpx.TimeoutException as exc:
        raise HTTPException(status_code=504, detail="The local AI request timed out.") from exc
    except httpx.HTTPError as exc:
        logger.exception("AI proxy request failed")
        raise HTTPException(status_code=502, detail="The AI gateway request failed.") from exc

    content_type = upstream.headers.get("content-type", "application/json")
    return Response(
        content=upstream.content,
        status_code=upstream.status_code,
        media_type=content_type.split(";", 1)[0],
    )


_STATUS_KEYS = ("ai_endpoint", "ai_endpoint_status", "ai_endpoint_heartbeat")
_STATUS_CACHE_TTL_SECONDS = 5.0
_STATUS_STALE_FALLBACK_SECONDS = 60.0
_cached_status_config: dict[str, str | None] | None = None
_cached_status_timestamp: float = 0.0


async def _is_local_ai_healthy() -> bool:
    """Check whether the local AI host (:8321) is reachable on this machine."""
    try:
        async with httpx.AsyncClient(
            timeout=httpx.Timeout(2.0, connect=1.5),
        ) as client:
            resp = await client.get(f"{settings.internal_ai_base_url}/health")
            if resp.status_code != 200:
                return False
            payload = resp.json()
            return isinstance(payload, dict) and payload.get("status") == "ok"
    except Exception:
        return False


async def _read_system_config(keys: tuple[str, ...]) -> dict[str, str | None]:
    """Read system_config rows using the service role key (bypasses RLS)."""
    global _cached_status_config, _cached_status_timestamp
    now = time.monotonic()
    if (
        keys == _STATUS_KEYS
        and _cached_status_config is not None
        and (now - _cached_status_timestamp) < _STATUS_CACHE_TTL_SECONDS
    ):
        return dict(_cached_status_config)

    service_headers = {
        "apikey": settings.supabase_service_role_key,
        "Authorization": f"Bearer {settings.supabase_service_role_key}",
    }
    key_filter = "in.(" + ",".join(keys) + ")"
    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(8.0)) as client:
            resp = await client.get(
                f"{settings.supabase_url}/rest/v1/system_config",
                params={"select": "key,value", "key": key_filter},
                headers=service_headers,
            )
            resp.raise_for_status()
            rows = resp.json()
    except Exception as exc:
        logger.warning("Failed to read system_config for AI status: %s", exc)
        if (
            keys == _STATUS_KEYS
            and _cached_status_config is not None
            and (now - _cached_status_timestamp) < _STATUS_STALE_FALLBACK_SECONDS
        ):
            return dict(_cached_status_config)
        raise HTTPException(status_code=503, detail="Could not read AI configuration.") from exc

    result = {row["key"]: row.get("value") for row in rows if isinstance(row, dict)}
    if keys == _STATUS_KEYS:
        _cached_status_config = dict(result)
        _cached_status_timestamp = now
    return result


@router.get("/local-health")
async def ai_local_health() -> dict[str, bool]:
    return {"local_ai": await _is_local_ai_healthy()}


@router.get("/status")
async def ai_status() -> dict[str, Any]:
    """Return AI endpoint configuration for the browser without relying on the
    browser's Supabase session. Reads system_config via the server-side service
    role key so RLS does not apply. The tunnel URL is already public config —
    the RLS policy allows any authenticated Supabase user to read it, so
    exposing it here without a session check is equivalent."""
    local_ai = await _is_local_ai_healthy()
    try:
        config = await _read_system_config(_STATUS_KEYS)
    except HTTPException:
        if local_ai:
            return {
                "ai_endpoint": "/controlpanelEflow/api",
                "ai_endpoint_status": "online",
                "ai_endpoint_heartbeat": datetime.now(timezone.utc).isoformat(),
                "local_ai": True,
            }
        raise
    return {
        "ai_endpoint": config.get("ai_endpoint"),
        "ai_endpoint_status": config.get("ai_endpoint_status"),
        "ai_endpoint_heartbeat": config.get("ai_endpoint_heartbeat"),
        "local_ai": local_ai,
    }


@router.post("/jobs")
async def enqueue_job(
    payload: ChatRequest,
    user: AuthenticatedUser = Depends(require_user),
):
    if payload.stream:
        raise HTTPException(status_code=400, detail="Queued AI jobs cannot stream.")
    return await _proxy("POST", "jobs", user, payload=checked_chat_payload(payload, user))


@router.get("/jobs/{job_id}")
async def get_job(
    job_id: str,
    user: AuthenticatedUser = Depends(require_user),
):
    return await _proxy("GET", f"jobs/{job_id}", user)


@router.post("/chat")
async def proxy_chat(
    payload: ChatRequest,
    user: AuthenticatedUser = Depends(require_user),
):
    """Compatibility route; new eFlow callers use the queued job API."""
    return await _proxy(
        "POST",
        "chat",
        user,
        payload=checked_chat_payload(payload, user),
        timeout_seconds=settings.ai_timeout_seconds,
    )
