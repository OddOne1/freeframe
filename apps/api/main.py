import os
from contextlib import asynccontextmanager
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from .config import settings
from .routers import auth, users, projects, upload, events, assets, me, comments, approvals, share, metadata, branding, notifications, admin, setup, folders, hls_proxy, zip_stream, site_settings, luts, email_settings, sidecars, contact, snippet, snippet_export, sync_peer, sync_admin, peers, project_invites, library, library_client
from .services.s3_service import ensure_bucket_exists
from .middleware.global_rate_limit import GlobalRateLimitMiddleware
from .middleware.setup_guard import SetupGuardMiddleware
from .middleware.account_gate import AccountGateMiddleware
from .middleware.no_cache_errors import NoCacheErrorsMiddleware

@asynccontextmanager
async def lifespan(app: FastAPI):
    ensure_bucket_exists()
    yield

_disable_docs = os.getenv("DISABLE_DOCS", "").lower() in ("true", "1", "yes")

app = FastAPI(
    title="FreeFrame API",
    description="Media review platform API",
    version="1.0.0",
    lifespan=lifespan,
    contact={"name": "FreeFrame", "url": "https://github.com/Techiebutler/freeframe"},
    license_info={"name": "MIT"},
    docs_url=None if _disable_docs else "/docs",
    redoc_url=None if _disable_docs else "/redoc",
    openapi_url=None if _disable_docs else "/openapi.json",
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        settings.frontend_url,
        "http://localhost:3000",
        "http://localhost:3001",
    ],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)
app.add_middleware(GlobalRateLimitMiddleware)
# §200 — added BEFORE SetupGuardMiddleware, which by Starlette's
# front-insertion rule makes it the INNER of the two. That order is the
# intended one: an instance with no superadmin at all should answer "not set
# up yet", not "your account setup is incomplete", and the outer guard
# short-circuits before this one ever looks at a token.
app.add_middleware(AccountGateMiddleware)
app.add_middleware(SetupGuardMiddleware)
# §128 — added LAST on purpose. Starlette's add_middleware inserts at the
# front of the stack, so the last one added is the OUTERMOST: this therefore
# sees the final status of every response, including the 429s the rate
# limiter returns and anything the setup guard short-circuits before a route
# is ever reached. Added earlier in this list, it would miss exactly those.
app.add_middleware(NoCacheErrorsMiddleware)

app.include_router(auth.router)
app.include_router(users.router)
app.include_router(projects.router)
app.include_router(project_invites.router)
app.include_router(upload.router)
app.include_router(events.router)
app.include_router(assets.router)
app.include_router(me.router)
app.include_router(comments.router)
app.include_router(approvals.router)
app.include_router(share.router)
app.include_router(metadata.router)
app.include_router(branding.router)
app.include_router(notifications.router)
app.include_router(admin.router)
app.include_router(setup.router)
app.include_router(folders.router)
app.include_router(hls_proxy.router)
# §217 — the streamed batch download. Its own router rather than a
# branch in hls_proxy: that one proxies one stored OBJECT, this one
# synthesises an archive from a frozen manifest, and the only thing they
# share is the Range parser (which zip_stream imports rather than
# re-implementing).
app.include_router(zip_stream.router)
# Direct machine-to-machine transfers: discovery + signaling only.
app.include_router(peers.router)
app.include_router(site_settings.router)
app.include_router(luts.router)
app.include_router(email_settings.router)
app.include_router(contact.router)
app.include_router(sidecars.router)
# SocialSnippet: settings, speakers, search and clip editing (routers/snippet.py).
app.include_router(snippet.router)
# SocialSnippet clip exports (routers/snippet_export.py).
app.include_router(snippet_export.router)
# Clip library: the team's routes, and the password-protected client links.
app.include_router(library.router)
app.include_router(library_client.router)
# Server-to-server backup (docs/server-sync.md): signed satellite->primary
# routes, and the admin page's routes.
app.include_router(sync_peer.router)
app.include_router(sync_admin.router)

@app.get("/health")
def health():
    return {"status": "ok"}
