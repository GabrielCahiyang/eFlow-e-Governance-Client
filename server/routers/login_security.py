"""Public password reset route (SMTP delivery fallback; sign-in & lockouts run on Supabase Edge Functions)."""
from fastapi import APIRouter, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.routing import APIRoute
from pydantic import BaseModel, ConfigDict, Field
from services import password_reset


class PrivateAuthRoute(APIRoute):
    def get_route_handler(self):
        original = super().get_route_handler()
        async def handler(request):
            try:
                response = await original(request)
                response.headers["Cache-Control"] = "no-store"
                return response
            except RequestValidationError:
                raise HTTPException(422, "Check the email address field.") from None
        return handler


router = APIRouter(prefix="/controlpanelEflow/api", tags=["login-security"], route_class=PrivateAuthRoute)


class ForgotPasswordPayload(BaseModel):
    model_config = ConfigDict(extra="forbid")
    email: str = Field(min_length=3, max_length=320)


@router.post("/auth/forgot-password")
def forgot_password(payload: ForgotPasswordPayload, request: Request):
    client_ip = request.client.host if request.client else "unknown"
    try:
        return password_reset.request_public_reset(payload.email, client_ip)
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(503, "The account security service is unavailable. Please try again shortly.") from None
