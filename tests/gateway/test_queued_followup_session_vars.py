"""A queued follow-up runs as ITS OWN sender with ITS OWN quoted message.

Session vars (HERMES_SESSION_USER_NAME / USER_ID / MESSAGE_ID / REPLY_TO_OWN_ID) are bound once per
inbound turn; a message queued while the agent was busy is run by the in-band follow-up, which must
rebind them. Before the fix a tool in the follow-up saw the first message's sender and quoted post
(kh9010 2026-12-14: a queued reply to photo Y was answered about photo X).
"""
import importlib
import sys
import types
from types import SimpleNamespace

import pytest

from gateway.config import Platform
from gateway.platforms.event import MessageEvent
from gateway.session import SessionContext, SessionSource
from gateway.session_context import bind_reply_to_own_id, get_session_env

from tests.gateway.test_queued_native_image_session_key import CaptureAdapter, _make_runner

_SEEN = ("HERMES_SESSION_USER_ID", "HERMES_SESSION_USER_NAME",
         "HERMES_SESSION_MESSAGE_ID", "HERMES_SESSION_REPLY_TO_OWN_ID")


class EnvCaptureAgent:
    seen = []

    def __init__(self, **kwargs):
        self.tools = []
        self.tool_progress_callback = kwargs.get("tool_progress_callback")

    def run_conversation(self, message, conversation_history=None, task_id=None, **kwargs):
        type(self).seen.append({name: get_session_env(name) for name in _SEEN})
        return {"final_response": f"done-{len(type(self).seen)}", "messages": [], "api_calls": 1}


def _source(uid, name, mid):
    return SessionSource(platform=Platform.TELEGRAM, chat_id="-1001", chat_type="group",
                         user_id=uid, user_name=name, message_id=mid)


@pytest.mark.asyncio
async def test_queued_followup_rebinds_sender_and_quoted_own_message(monkeypatch, tmp_path):
    EnvCaptureAgent.seen = []
    fake_dotenv = types.ModuleType("dotenv")
    fake_dotenv.load_dotenv = lambda *args, **kwargs: None
    monkeypatch.setitem(sys.modules, "dotenv", fake_dotenv)
    fake_run_agent = types.ModuleType("run_agent")
    fake_run_agent.AIAgent = EnvCaptureAgent
    monkeypatch.setitem(sys.modules, "run_agent", fake_run_agent)
    gateway_run = importlib.import_module("gateway.run")
    monkeypatch.setattr(gateway_run, "_hermes_home", tmp_path)
    monkeypatch.setattr(gateway_run, "_resolve_runtime_agent_kwargs", lambda: {"api_key": "***"})

    adapter = CaptureAdapter()
    runner = _make_runner(adapter)
    key = "agent:main:telegram:group:-1001"
    first_source = _source("u-anna", "Anna", "m-1")
    first = MessageEvent(text="who is this?", source=first_source, message_id="m-1",
                         reply_to_message_id="photo-X", reply_to_is_own_message=True)
    # What _hmwa_prepare_turn binds for the first turn.
    runner._set_session_env(SessionContext(source=first_source, connected_platforms=[], home_channels={},
                                           session_key=key, session_id="sess-1"))
    bind_reply_to_own_id(first)

    adapter._pending_messages[key] = MessageEvent(
        text="and this one?", source=_source("u-ravi", "Ravi", "m-2"), message_id="m-2",
        reply_to_message_id="photo-Y", reply_to_is_own_message=True)

    result = await runner._run_agent(message="who is this?", context_prompt="", history=[],
                                     source=first_source, session_id="sess-1", session_key=key)

    assert result["final_response"] == "done-2"
    first_seen, followup_seen = EnvCaptureAgent.seen
    assert first_seen == {"HERMES_SESSION_USER_ID": "u-anna", "HERMES_SESSION_USER_NAME": "Anna",
                          "HERMES_SESSION_MESSAGE_ID": "m-1", "HERMES_SESSION_REPLY_TO_OWN_ID": "photo-X"}
    assert followup_seen == {"HERMES_SESSION_USER_ID": "u-ravi", "HERMES_SESSION_USER_NAME": "Ravi",
                             "HERMES_SESSION_MESSAGE_ID": "m-2", "HERMES_SESSION_REPLY_TO_OWN_ID": "photo-Y"}
