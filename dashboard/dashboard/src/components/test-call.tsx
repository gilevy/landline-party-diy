import { CompanionUI } from "./computer-companions";
import { Mic, PhoneOff } from "lucide-react";
import { useContext, useEffect, useRef, useState } from "react";
import { agentPromptText } from "../../../shared/contracts/agent-prompt";
import type { AgentLanguage } from "../../../shared/contracts/flow";
import type { AiVoiceId } from "../../../shared/contracts/integrations";
import { addTestCallWords, testCallClock, testCallEndMessage, type TestCallLine } from "@/port/test-call";
import type { DashboardPort, TestCallEvent, TestCallHandle } from "@/port/types";
import { Button } from "./ui/button";

/** Shown in place of a working button where there is no Worker to call: the sample preview and the unconfigured build. */
export const TEST_CALL_UNAVAILABLE = "Try it works when this dashboard is connected to your Worker. This preview has no Worker, so it cannot call the agent.";
export const TEST_CALL_HELP =
  "Talk to this agent from this computer, using the prompt as it is in the box now, before you save or apply it. It uses your microphone and speakers. Nothing is recorded or saved, and a test call ends after 5 minutes.";
export const TEST_CALL_NEEDS_PROMPT = "Write a prompt first. Try it uses the prompt in the box.";

type Phase = "idle" | "connecting" | "live";

/**
 * "Try it": a test call to the agent with the editor's current prompt, language, voice and greet-first setting. Only the
 * live entry's port can place one; elsewhere the button is shown off, with the reason. The live words are kept in
 * this component only.
 */
export function TestCallPanel({
  port,
  prompt,
  language,
  greetFirst,
  companionActions,
  provider,
  voice,
}: {
  port: DashboardPort;
  prompt: string;
  language: AgentLanguage;
  greetFirst: boolean;
  companionActions?: string[];
  /** The editor's AI agent, saved or not. */
  provider: AiVoiceId;
  /** The editor's voice for that agent, saved or not. Null: the agent's default voice. */
  voice: string | null;
}) {
  const [approval, setApproval] = useState<Extract<TestCallEvent, {type:"approval"}>>();
  const [unavailable, setUnavailable] = useState(false);
  const ui = useContext(CompanionUI);
  const [phase, setPhase] = useState<Phase>("idle");
  const [lines, setLines] = useState<TestCallLine[]>([]);
  const [elapsedMs, setElapsedMs] = useState(0);
  const [endMessage, setEndMessage] = useState<string | null>(null);
  const handle = useRef<TestCallHandle | null>(null);

  // Leaving the editor hangs up.
  useEffect(
    () => () => {
      handle.current?.hangUp();
      handle.current = null;
    },
    [],
  );

  const available = typeof port.startTestCall === "function";
  const checkedPrompt = agentPromptText(prompt);
  const inCall = phase !== "idle";

  function onEvent(event: TestCallEvent) {
    switch (event.type) {
      case "actions_unavailable":
        setUnavailable(true);
        return;
      case "approval":
        setApproval(event);
        return;
      case "approval_end":
        setApproval(undefined);
        return;
      case "connecting":
        setPhase("connecting");
        return;
      case "ready":
        setPhase("live");
        return;
      case "words":
        setLines((current) => addTestCallWords(current, event.who, event.text));
        return;
      case "tick":
        setElapsedMs(event.elapsedMs);
        return;
      case "ended":
        setApproval(undefined);
        handle.current = null;
        setPhase("idle");
        setEndMessage(testCallEndMessage(event.reason));
        return;
    }
  }

  function start() {
    if (!port.startTestCall || checkedPrompt === undefined || inCall) return;
    setUnavailable(false);
    setLines([]);
    setElapsedMs(0);
    setEndMessage(null);
    setPhase("connecting");
    handle.current = port.startTestCall({ prompt: checkedPrompt, language, greetFirst, provider, voice, ...(companionActions?.length ? {companionActions} : {}) }, onEvent);
  }

  const describedBy = !available ? "test-call-unavailable" : checkedPrompt === undefined ? "test-call-needs-prompt" : "test-call-help";

  return (
    <section className="test-call" aria-labelledby="test-call-title">
      <div className="test-call-head">
        <h2 id="test-call-title">Try it</h2>
        {inCall ? (
          <span className="test-call-clock" aria-label={`Time ${testCallClock(elapsedMs)}`}>
            {testCallClock(elapsedMs)}
          </span>
        ) : null}
      </div>
      {!available ? (
        <p id="test-call-unavailable" className="hint">
          {TEST_CALL_UNAVAILABLE}
        </p>
      ) : (
        <p id="test-call-help" className="hint">
          {TEST_CALL_HELP}
        </p>
      )}
      {available && checkedPrompt === undefined && !inCall ? (
        <p id="test-call-needs-prompt" className="hint">
          {TEST_CALL_NEEDS_PROMPT}
        </p>
      ) : null}
      <p className="test-call-status" role="status">
        {phase === "connecting" ? "Connecting. Allow the microphone if the browser asks." : approval ? "Microphone paused for approval." : phase === "live" ? "Connected. Speak now." : endMessage ?? ""}
      </p>
      {inCall || lines.length > 0 ? (
        <div className="test-call-words" aria-label="What was said" aria-live="polite">
          {lines.length === 0 ? (
            <p className="hint">Words appear here as you and the agent talk. They are shown here only and not saved.</p>
          ) : (
            lines.map((line, index) => (
              <p key={index} data-who={line.who}>
                <strong>{line.who === "caller" ? "You" : "Agent"}:</strong> {line.text}
              </p>
            ))
          )}
        </div>
      ) : null}
      {unavailable && inCall && <p className="alert">Some computer actions are unavailable. Check the connection and approval PIN, then start another call.</p>}
      {approval && ui && <ui.Approval key={approval.request} approval={approval} decide={pin => handle.current?.approve?.(approval.request, pin)} />}
      <div className="test-call-actions">
        {inCall ? (
          <Button type="button" variant="outline" onClick={() => handle.current?.hangUp()}>
            <PhoneOff aria-hidden="true" />
            Hang up
          </Button>
        ) : (
          <Button type="button" variant="outline" disabled={!available || checkedPrompt === undefined} aria-describedby={describedBy} onClick={start}>
            <Mic aria-hidden="true" />
            Try it
          </Button>
        )}
      </div>
    </section>
  );
}
