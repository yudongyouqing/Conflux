import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { WEB_CONSOLE_ID, type Message, type WorkflowRun } from "@conflux/shared";
import { startHttpServer } from "../http/server.js";

const FEDERATION_SECRET = "console-guard-secret-578";
const REMOTE_LAN_IP = "192.168.1.77";

const JSON_HEADERS = { "Content-Type": "application/json" };
const consoleJson = { ...JSON_HEADERS, "X-Session-Id": WEB_CONSOLE_ID };
const agentJson = (id: string) => ({ ...JSON_HEADERS, "X-Session-Id": id });

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
    srv.on("error", reject);
  });
}

interface GuardServer {
  app: FastifyInstance;
  baseUrl: string;
  dataDir: string;
  cleanup: () => Promise<void>;
}

async function startGuardServer(secret: string | null = FEDERATION_SECRET): Promise<GuardServer> {
  const dataDir = mkdtempSync(join(tmpdir(), "conflux-console-guard-"));
  const port = await getFreePort();
  const app = await startHttpServer({
    host: "127.0.0.1",
    port,
    overrideDataDir: dataDir,
    discoveryOptions: { enabled: false },
    // secret === null leaves the stored federation secret empty (the default
    // install state); a header secret can never admit anyone then.
    federationOptions: secret === null ? {} : { secret },
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  // Pair cooldown would 429 the rapid sequential probe calls below.
  const setCooldown = await fetch(`${baseUrl}/settings`, {
    method: "PUT",
    headers: consoleJson,
    body: JSON.stringify({ pair_cooldown_ms: 0 }),
  });
  assert.equal(setCooldown.status, 200);
  return {
    app,
    baseUrl,
    dataDir,
    cleanup: async () => {
      await app.close();
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    },
  };
}

async function seedExternalPeer(
  baseUrl: string,
  dataDir: string,
  id: string,
  incoming_call_mode: "auto" | "ask" | "dnd",
): Promise<void> {
  const res = await fetch(`${baseUrl}/mesh/peers/heartbeat`, {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({
      session_id: id,
      cwd: dataDir,
      host: "guard-host",
      runtime: "claude",
      name: id,
      incoming_call_mode,
    }),
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { peer: { id: string; incoming_call_mode: string } };
  assert.equal(body.peer.id, id);
  assert.equal(body.peer.incoming_call_mode, incoming_call_mode);
}

async function placeCall(
  baseUrl: string,
  headers: Record<string, string>,
  body: { from_thread?: string; to_thread: string; question: string },
): Promise<{ status: number; message?: Message; error?: string }> {
  const res = await fetch(`${baseUrl}/mesh/calls`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const json = (await res.json().catch(() => ({}))) as { message?: Message | string };
  return {
    status: res.status,
    message: typeof json.message === "object" ? json.message : undefined,
    error: typeof json.message === "string" ? json.message : undefined,
  };
}

async function getCall(baseUrl: string, id: number): Promise<Message | undefined> {
  const res = await fetch(`${baseUrl}/mesh/calls?status=all&limit=500`);
  const body = (await res.json()) as { calls: Message[] };
  return body.calls.find((c) => c.id === id);
}

test("workflow human_gate cannot self-complete; terminal steps stay settled; gate answers console-only", async () => {
  const srv = await startGuardServer();
  try {
    const created = await fetch(`${srv.baseUrl}/workflows`, {
      method: "POST",
      headers: consoleJson,
      body: JSON.stringify({
        name: "gate-only-wf",
        steps: [
          {
            key: "gate",
            title: "Human Gate",
            kind: "human_gate",
            depends_on: [],
            prompt_template: "",
          },
        ],
      }),
    });
    assert.equal(created.status, 201);
    const workflowId = ((await created.json()) as { workflow: { id: number } }).workflow.id;

    const started = await fetch(`${srv.baseUrl}/workflows/${workflowId}/runs`, {
      method: "POST",
      headers: consoleJson,
      body: JSON.stringify({ input: "guard-audit" }),
    });
    assert.equal(started.status, 201);
    const run = ((await started.json()) as { run: WorkflowRun }).run;
    assert.equal(run.status, "waiting_human");
    const gateStep = run.steps.find((s) => s.step_key === "gate")!;
    assert.equal(gateStep.status, "waiting_human");

    // An agent completing the gate itself must be refused (audit F7-05).
    const agentComplete = await fetch(`${srv.baseUrl}/workflow-steps/${gateStep.id}/complete`, {
      method: "POST",
      headers: agentJson("rogue-agent"),
      body: JSON.stringify({ status: "done", output: "self-approved" }),
    });
    assert.equal(agentComplete.status, 403);
    assert.match((await agentComplete.json()).message, /human_gate/);

    // Even the console identity cannot settle a gate through /complete: the
    // approval flow is the only path.
    const consoleComplete = await fetch(`${srv.baseUrl}/workflow-steps/${gateStep.id}/complete`, {
      method: "POST",
      headers: consoleJson,
      body: JSON.stringify({ status: "done", output: "backdoor" }),
    });
    assert.equal(consoleComplete.status, 403);

    let current = (await (await fetch(`${srv.baseUrl}/workflow-runs/${run.id}`)).json()) as {
      run: WorkflowRun;
    };
    assert.equal(
      current.run.steps.find((s) => s.step_key === "gate")?.status,
      "waiting_human",
      "gate must stay waiting_human after refused completions",
    );

    // Agent sessions cannot answer the gate either.
    const agentApprove = await fetch(`${srv.baseUrl}/workflow-steps/${gateStep.id}/approve`, {
      method: "POST",
      headers: agentJson("rogue-agent"),
      body: JSON.stringify({ approved: true }),
    });
    assert.equal(agentApprove.status, 403);
    assert.match((await agentApprove.json()).message, /console only/);

    // The human approval flow settles the gate and completes the single-step run.
    const approved = await fetch(`${srv.baseUrl}/workflow-steps/${gateStep.id}/approve`, {
      method: "POST",
      headers: consoleJson,
      body: JSON.stringify({ approved: true, comment: "guard-audit ok" }),
    });
    assert.equal(approved.status, 200);
    const approvedRun = ((await approved.json()) as { run: WorkflowRun }).run;
    assert.equal(approvedRun.status, "completed");
    assert.equal(approvedRun.steps.find((s) => s.step_key === "gate")?.status, "done");

    // A late completion of a settled step is a conflict, never a rewrite.
    const lateComplete = await fetch(`${srv.baseUrl}/workflow-steps/${gateStep.id}/complete`, {
      method: "POST",
      headers: consoleJson,
      body: JSON.stringify({ status: "done", output: "late rewrite" }),
    });
    assert.equal(lateComplete.status, 409);
    assert.match((await lateComplete.json()).message, /terminal/);

    current = (await (await fetch(`${srv.baseUrl}/workflow-runs/${run.id}`)).json()) as {
      run: WorkflowRun;
    };
    const settled = current.run.steps.find((s) => s.step_key === "gate")!;
    assert.equal(settled.status, "done");
    assert.notEqual(settled.output, "late rewrite");
    assert.equal(current.run.status, "completed");
  } finally {
    await srv.cleanup();
  }
});

test("mesh replies: awaiting_approval and cancelled calls cannot be flipped to replied; console identity cannot be spoofed", async () => {
  const srv = await startGuardServer();
  try {
    await seedExternalPeer(srv.baseUrl, srv.dataDir, "guard-callee-ask", "ask");
    await seedExternalPeer(srv.baseUrl, srv.dataDir, "guard-caller", "auto");

    // Agent -> ask-mode callee parks in awaiting_approval.
    const call = await placeCall(srv.baseUrl, agentJson("guard-caller"), {
      to_thread: "guard-callee-ask",
      question: "review the guardrails?",
    });
    assert.equal(call.status, 201);
    assert.equal(call.message?.status, "awaiting_approval");
    const msgId = call.message!.id;

    // The addressee replying directly must not bypass human approval (audit F7-02).
    const earlyReply = await fetch(`${srv.baseUrl}/mesh/calls/${msgId}/reply`, {
      method: "POST",
      headers: agentJson("guard-callee-ask"),
      body: JSON.stringify({ reply: "answered without approval" }),
    });
    assert.equal(earlyReply.status, 409);
    assert.match((await earlyReply.json()).message, /awaiting human approval/);
    assert.equal((await getCall(srv.baseUrl, msgId))?.status, "awaiting_approval");

    // An agent session may not claim the console identity on calls or replies
    // (audit F7-01): that identity bypasses DND/approval/hop/cooldown.
    const spoofCall = await placeCall(srv.baseUrl, agentJson("guard-caller"), {
      from_thread: WEB_CONSOLE_ID,
      to_thread: "guard-callee-ask",
      question: "spoofed console call",
    });
    assert.equal(spoofCall.status, 403);
    assert.match(spoofCall.error ?? "", /web-console/);
    const spoofReply = await fetch(`${srv.baseUrl}/mesh/calls/${msgId}/reply`, {
      method: "POST",
      headers: agentJson("guard-caller"),
      body: JSON.stringify({ reply: "spoofed console reply", from_thread: WEB_CONSOLE_ID }),
    });
    assert.equal(spoofReply.status, 403);

    // Human approves -> pending; the addressee reply now lands.
    const approve = await fetch(`${srv.baseUrl}/mesh/calls/${msgId}/approve`, {
      method: "POST",
      headers: consoleJson,
      body: "{}",
    });
    assert.equal(approve.status, 200);
    const goodReply = await fetch(`${srv.baseUrl}/mesh/calls/${msgId}/reply`, {
      method: "POST",
      headers: agentJson("guard-callee-ask"),
      body: JSON.stringify({ reply: "LGTM" }),
    });
    assert.equal(goodReply.status, 200);
    assert.equal(((await goodReply.json()) as { message: Message }).message.status, "replied");

    // A call the user hung up stays cancelled despite a late reply.
    const call2 = await placeCall(srv.baseUrl, agentJson("guard-caller"), {
      to_thread: "guard-callee-ask",
      question: "call to cancel",
    });
    assert.equal(call2.message?.status, "awaiting_approval");
    const hangup = await fetch(`${srv.baseUrl}/mesh/calls/${call2.message!.id}/hangup`, {
      method: "POST",
      headers: consoleJson,
      body: JSON.stringify({ reason: "user hung up" }),
    });
    assert.equal(hangup.status, 200);
    assert.equal(((await hangup.json()) as { message: Message }).message.status, "cancelled");

    const lateReply = await fetch(`${srv.baseUrl}/mesh/calls/${call2.message!.id}/reply`, {
      method: "POST",
      headers: agentJson("guard-callee-ask"),
      body: JSON.stringify({ reply: "late answer" }),
    });
    assert.equal(lateReply.status, 409);
    assert.match((await lateReply.json()).message, /cancelled/);
    assert.equal((await getCall(srv.baseUrl, call2.message!.id))?.status, "cancelled");

    // Replying to an already-replied call is a conflict too, not a rewrite.
    const doubleReply = await fetch(`${srv.baseUrl}/mesh/calls/${msgId}/reply`, {
      method: "POST",
      headers: agentJson("guard-callee-ask"),
      body: JSON.stringify({ reply: "overwrite the first answer" }),
    });
    assert.equal(doubleReply.status, 409);

    // The legit console pattern — console header placing a call on behalf of an
    // agent thread — keeps working from the loopback console.
    const onBehalf = await placeCall(srv.baseUrl, consoleJson, {
      from_thread: "guard-caller",
      to_thread: "guard-callee-ask",
      question: "console acting for the agent",
    });
    assert.equal(onBehalf.status, 201);
  } finally {
    await srv.cleanup();
  }
});

test("console-only mutations refuse non-loopback callers without a valid federation secret", async () => {
  const srv = await startGuardServer();
  try {
    await seedExternalPeer(srv.baseUrl, srv.dataDir, "remote-guard-callee", "ask");
    await seedExternalPeer(srv.baseUrl, srv.dataDir, "remote-guard-caller", "auto");

    const call = await placeCall(srv.baseUrl, agentJson("remote-guard-caller"), {
      to_thread: "remote-guard-callee",
      question: "awaiting call for admission probes",
    });
    assert.equal(call.status, 201);
    const msgId = call.message!.id;

    const createdWf = await fetch(`${srv.baseUrl}/workflows`, {
      method: "POST",
      headers: consoleJson,
      body: JSON.stringify({
        name: "admission-wf",
        steps: [
          { key: "gate", title: "Gate", kind: "human_gate", depends_on: [], prompt_template: "" },
        ],
      }),
    });
    assert.equal(createdWf.status, 201);
    const workflowId = ((await createdWf.json()) as { workflow: { id: number } }).workflow.id;
    const startedRun = await fetch(`${srv.baseUrl}/workflows/${workflowId}/runs`, {
      method: "POST",
      headers: consoleJson,
      body: JSON.stringify({ input: "seed" }),
    });
    assert.equal(startedRun.status, 201);
    const gateStepId = ((await startedRun.json()) as { run: WorkflowRun }).run.steps[0]!.id;

    const createdRoom = await fetch(`${srv.baseUrl}/rooms`, {
      method: "POST",
      headers: consoleJson,
      body: JSON.stringify({ name: "admission-room", members: ["remote-guard-callee"] }),
    });
    assert.equal(createdRoom.status, 201);
    const roomId = ((await createdRoom.json()) as { room: { id: number } }).room.id;

    // Every console-only mutation refuses a LAN caller with no secret.
    const remotePost = (url: string, headers: Record<string, string> = {}, payload: unknown = {}) =>
      srv.app.inject({ method: "POST", url, remoteAddress: REMOTE_LAN_IP, headers, payload });

    assert.equal(
      (
        await remotePost(`/threads/remote-guard-callee/call-mode`, consoleJson, {
          incoming_call_mode: "auto",
        })
      ).statusCode,
      403,
    );
    assert.equal((await remotePost(`/mesh/calls/${msgId}/approve`, consoleJson)).statusCode, 403);
    assert.equal((await remotePost(`/mesh/calls/${msgId}/hangup`, consoleJson)).statusCode, 403);
    assert.equal((await remotePost(`/rooms`, consoleJson, { name: "lan-room" })).statusCode, 403);
    assert.equal(
      (await remotePost(`/rooms/${roomId}/broadcast`, consoleJson, { prompt: "lan broadcast" }))
        .statusCode,
      403,
    );
    assert.equal(
      (
        await remotePost(`/workflows`, consoleJson, {
          name: "lan-wf",
          steps: [{ key: "gate", kind: "human_gate", depends_on: [], prompt_template: "" }],
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (await remotePost(`/workflows/${workflowId}/runs`, consoleJson, { input: "lan run" }))
        .statusCode,
      403,
    );
    assert.equal(
      (await remotePost(`/workflow-steps/${gateStepId}/approve`, consoleJson, { approved: true }))
        .statusCode,
      403,
    );
    // Claiming the console identity (explicitly or by header default) remotely
    // is refused as well.
    assert.equal(
      (
        await remotePost(`/mesh/calls`, consoleJson, {
          from_thread: WEB_CONSOLE_ID,
          to_thread: "remote-guard-callee",
          question: "spoofed remote console call",
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (
        await remotePost(
          `/mesh/calls`,
          {},
          {
            to_thread: "remote-guard-callee",
            question: "defaulted console identity",
          },
        )
      ).statusCode,
      403,
    );
    // Sibling routes that fold a missing session header into the console
    // identity get the same refusal: asks, replies, summons, handoffs, room
    // membership, workflow lifecycle, and settings/guardrail tampering.
    assert.equal(
      (
        await remotePost(`/messages/ask`, {}, {
          to_thread: "remote-guard-callee",
          question: "headerless remote ask",
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (await remotePost(`/messages/${msgId}/reply`, {}, { reply: "headerless remote reply" }))
        .statusCode,
      403,
    );
    assert.equal(
      (await remotePost(`/mesh/calls/${msgId}/reply`, {}, { reply: "headerless remote reply" }))
        .statusCode,
      403,
    );
    assert.equal(
      (
        await remotePost(`/rooms/${roomId}/summon`, {}, {
          executor_thread_id: "remote-guard-callee",
          prompt: "headerless remote summon",
        })
      ).statusCode,
      403,
    );
    // An empty-string sender must not slip past the gate: the core folds it
    // into the console identity ("web-console"), so it needs the same refusal.
    assert.equal(
      (
        await remotePost(`/rooms/${roomId}/summon`, {}, {
          executor_thread_id: "remote-guard-callee",
          prompt: "empty-string sender summon",
          sender_thread_id: "",
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (
        await remotePost(`/handoff`, {}, {
          to_thread: "remote-guard-callee",
          prompt: "headerless remote handoff",
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (await remotePost(`/rooms/${roomId}/join`, {}, { thread_id: "remote-guard-callee" }))
        .statusCode,
      403,
    );
    assert.equal(
      (
        await srv.app.inject({
          method: "DELETE",
          url: `/rooms/${roomId}`,
          remoteAddress: REMOTE_LAN_IP,
          headers: { "X-Session-Id": WEB_CONSOLE_ID },
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (
        await srv.app.inject({
          method: "DELETE",
          url: `/workflows/${workflowId}`,
          remoteAddress: REMOTE_LAN_IP,
          headers: { "X-Session-Id": WEB_CONSOLE_ID },
        })
      ).statusCode,
      403,
    );
    assert.equal((await remotePost(`/workflow-runs/1/cancel`, consoleJson)).statusCode, 403);
    assert.equal(
      (
        await srv.app.inject({
          method: "PUT",
          url: "/settings",
          remoteAddress: REMOTE_LAN_IP,
          headers: consoleJson,
          payload: { pair_cooldown_ms: 0 },
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (
        await remotePost(`/settings/reset-all`, consoleJson, { confirm: "RESET_ALL" })
      ).statusCode,
      403,
    );
    assert.equal((await getCall(srv.baseUrl, msgId))?.status, "awaiting_approval");

    // Read routes stay reachable so remote dashboards keep working.
    assert.equal(
      (
        await srv.app.inject({
          method: "GET",
          url: "/mesh/calls?status=all",
          remoteAddress: REMOTE_LAN_IP,
        })
      ).statusCode,
      200,
    );

    // Agent-identity calls from the LAN remain open — DND/ask/hop/cooldown
    // guardrails still govern them.
    const lanAgentCall = await remotePost(`/mesh/calls`, agentJson("remote-guard-caller"), {
      to_thread: "remote-guard-callee",
      question: "lan agent call",
    });
    assert.equal(lanAgentCall.statusCode, 201);

    // A wrong secret never admits the caller.
    assert.equal(
      (
        await remotePost(
          `/threads/remote-guard-callee/call-mode`,
          { ...consoleJson, "X-Conflux-Federation-Secret": "wrong-secret" },
          { incoming_call_mode: "auto" },
        )
      ).statusCode,
      403,
    );

    // The valid federation secret admits the remote console operator.
    const secretHeaders = { ...consoleJson, "X-Conflux-Federation-Secret": FEDERATION_SECRET };
    assert.equal(
      (
        await remotePost(`/threads/remote-guard-callee/call-mode`, secretHeaders, {
          incoming_call_mode: "auto",
        })
      ).statusCode,
      200,
    );
    assert.equal((await remotePost(`/mesh/calls/${msgId}/approve`, secretHeaders)).statusCode, 200);
    assert.equal((await getCall(srv.baseUrl, msgId))?.status, "pending");
    assert.equal(
      (await remotePost(`/rooms`, secretHeaders, { name: "secret-room" })).statusCode,
      201,
    );
    assert.equal(
      (
        await remotePost(`/rooms/${roomId}/broadcast`, secretHeaders, {
          prompt: "secret broadcast",
        })
      ).statusCode,
      200,
    );
    assert.equal(
      (await remotePost(`/workflows/${workflowId}/runs`, secretHeaders, { input: "secret run" }))
        .statusCode,
      201,
    );
    assert.equal(
      (await remotePost(`/workflow-steps/${gateStepId}/approve`, secretHeaders, { approved: true }))
        .statusCode,
      200,
    );
    // And with the secret, a console-identity call is admitted remotely.
    const secretConsoleCall = await remotePost(`/mesh/calls`, secretHeaders, {
      to_thread: "remote-guard-callee",
      question: "remote console call with secret",
    });
    assert.equal(secretConsoleCall.statusCode, 201);

    // The secret also admits the console-defaulted sibling routes, and
    // agent-identified asks from the LAN stay governed-but-open.
    assert.equal(
      (
        await remotePost(`/messages/${msgId}/reply`, secretHeaders, { reply: "secret reply" })
      ).statusCode,
      200,
    );
    assert.equal((await getCall(srv.baseUrl, msgId))?.status, "replied");
    assert.equal(
      (
        await remotePost(`/messages/ask`, agentJson("remote-guard-caller"), {
          to_thread: "remote-guard-callee",
          question: "agent ask from the LAN",
        })
      ).statusCode,
      200,
    );

    // Loopback console keeps full destructive authority: the room deleted by
    // the local user disappears from the listing.
    const deletedRoom = await fetch(`${srv.baseUrl}/rooms/${roomId}`, {
      method: "DELETE",
      headers: { "X-Session-Id": WEB_CONSOLE_ID },
    });
    assert.equal(deletedRoom.status, 200);
    const roomsAfter = (await (await fetch(`${srv.baseUrl}/rooms`)).json()) as {
      rooms: Array<{ id: number }>;
    };
    assert.equal(
      roomsAfter.rooms.some((r) => r.id === roomId),
      false,
      "loopback console must still be able to delete rooms",
    );
    const deletedWf = await fetch(`${srv.baseUrl}/workflows/${workflowId}`, {
      method: "DELETE",
      headers: { "X-Session-Id": WEB_CONSOLE_ID },
    });
    assert.equal(deletedWf.status, 200);
  } finally {
    await srv.cleanup();
  }
});

test("default no-secret deployments still refuse remote console mutations", async () => {
  const srv = await startGuardServer(null);
  try {
    await seedExternalPeer(srv.baseUrl, srv.dataDir, "nosecret-callee", "auto");
    await seedExternalPeer(srv.baseUrl, srv.dataDir, "nosecret-caller", "auto");

    // Empty stored secret (the default install state): a LAN caller is never
    // admitted — and presenting a header secret cannot help either.
    assert.equal(
      (
        await srv.app.inject({
          method: "POST",
          url: "/rooms",
          remoteAddress: REMOTE_LAN_IP,
          headers: consoleJson,
          payload: { name: "nosecret-room" },
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (
        await srv.app.inject({
          method: "POST",
          url: "/rooms",
          remoteAddress: REMOTE_LAN_IP,
          headers: { ...consoleJson, "X-Conflux-Federation-Secret": "anything" },
          payload: { name: "nosecret-room" },
        })
      ).statusCode,
      403,
    );

    // Loopback console and agent-identified remote asks keep working.
    const localRoom = await fetch(`${srv.baseUrl}/rooms`, {
      method: "POST",
      headers: consoleJson,
      body: JSON.stringify({ name: "loopback-room" }),
    });
    assert.equal(localRoom.status, 201);
    const agentAsk = await srv.app.inject({
      method: "POST",
      url: "/messages/ask",
      remoteAddress: REMOTE_LAN_IP,
      headers: agentJson("nosecret-caller"),
      payload: { to_thread: "nosecret-callee", question: "agent ask without secret" },
    });
    assert.equal(agentAsk.statusCode, 200);
  } finally {
    await srv.cleanup();
  }
});
