"""Send a run-summary email via SMTP.

Credentials are read from %APPDATA%\\PremiereAutostage\\settings.json — they
are never bundled with the app. The function does nothing if no recipient
address is configured.
"""
from __future__ import annotations

import smtplib
import ssl
from email.mime.text import MIMEText
from email.mime.multipart import MIMEMultipart
from datetime import datetime


def send_summary(summary, seq_name: str | None = None, log=None):
    """Send a post-run email if the user has configured one.

    summary: a job.Summary instance.
    seq_name: the new sequence name (for the subject line).
    log: optional callable(str) for status messages.
    """
    from . import settings as _settings

    s = _settings.load()
    to_addr = (s.get("notify_email") or "").strip()
    if not to_addr:
        return  # not configured

    smtp_host = (s.get("smtp_host") or "smtp.gmail.com").strip()
    smtp_port = int(s.get("smtp_port") or 587)
    from_addr = (s.get("smtp_user") or "").strip()
    password = (s.get("smtp_password") or "").strip()

    if not from_addr or not password:
        if log:
            log("   Email: notify address is set but SMTP login is not configured — skipping email.")
        return

    # Build the message
    has_issues = bool(summary.colour_failed or summary.warp_failed or summary.errors
                      or summary.stopped or not summary.saved)
    subject = (
        f"Autostage {'⚠ issues' if has_issues else '✓ done'}"
        + (f" — {seq_name}" if seq_name else "")
    )

    lines = [f"Autostage run finished at {datetime.now():%Y-%m-%d %H:%M:%S}", ""]
    if seq_name:
        lines += [f"Sequence: {seq_name}", ""]

    lines += [
        f"Clips coloured:    {summary.coloured}",
        f"Nests stabilised:  {summary.stabilised}",
    ]
    if summary.sweep:
        lines.append(f"Final sweep:       {summary.sweep}")
    if summary.rendered is not None:
        lines.append(f"Render In to Out:  {summary.rendered}")
    lines.append("Project saved." if summary.saved else "⚠ Project NOT saved.")
    if summary.stopped:
        lines.append("⚠ Run stopped early (you pressed Stop or a crash occurred).")

    if summary.colour_failed:
        lines += ["", "── Clips needing a manual colour check ──────────────────"]
        for clip, tc, why in summary.colour_failed:
            lines.append(f"  {tc}  {clip}  ({why})")

    if summary.warp_failed:
        lines += ["", "── Nests needing a manual warp check ────────────────────"]
        for clip, tc, why in summary.warp_failed:
            lines.append(f"  {tc}  {clip}  ({why})")

    if summary.errors:
        lines += ["", "── Errors ───────────────────────────────────────────────"]
        for e in summary.errors:
            lines.append(f"  {e}")

    if not has_issues:
        lines += ["", "Everything completed without issues."]

    body = "\n".join(lines)

    msg = MIMEMultipart("alternative")
    msg["Subject"] = subject
    msg["From"] = from_addr
    msg["To"] = to_addr
    msg.attach(MIMEText(body, "plain", "utf-8"))

    try:
        context = ssl.create_default_context()
        with smtplib.SMTP(smtp_host, smtp_port, timeout=30) as server:
            server.ehlo()
            server.starttls(context=context)
            server.login(from_addr, password)
            server.sendmail(from_addr, to_addr, msg.as_string())
        if log:
            log(f"   Email summary sent to {to_addr}.")
    except Exception as e:
        if log:
            log(f"   Email: could not send ({e}). Check your SMTP settings.")
