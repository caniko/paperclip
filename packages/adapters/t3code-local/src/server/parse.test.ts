import { describe, expect, it, vi } from "vitest";
import { printT3CodeStreamEvent } from "../cli/format-event.js";
import {
  isPaperclipAdmissionDaemonError,
  isT3ProjectNotFound,
  isT3ServerUnavailable,
  isT3ThreadNotFound,
  parseT3AdmissionReceipt,
  parseT3RunResult,
  parseT3ThreadList,
} from "./parse.js";

describe("t3 CLI output parsing", () => {
  it("takes the last JSON result line and ignores log lines", () => {
    const stdout = [
      "{\"note\":\"not a result\"}",
      "starting",
      JSON.stringify({ threadId: "t1", runId: "r1", status: "completed", reply: "hi", error: null }),
      "",
    ].join("\n");
    expect(parseT3RunResult(stdout)).toEqual({ threadId: "t1", runId: "r1", status: "completed", reply: "hi", error: null });
    expect(parseT3RunResult("No JSON here\n{broken")).toBeNull();
  });

  it("keeps the admitted run separate from the run that produced the reply", () => {
    const launch = { threadId: "t1", runId: "wake-run", admittedRunId: "launch-run" };
    expect(parseT3RunResult(JSON.stringify({ ...launch, status: "completed", reply: "hi" })))
      .toEqual({ ...launch, status: "completed", reply: "hi", error: null });
    const receipt = JSON.stringify({ ...launch, event: "admitted" });
    expect(parseT3RunResult(receipt)).toBeNull();
    expect(parseT3AdmissionReceipt(receipt)).toEqual({ threadId: "t1", admittedRunId: "launch-run" });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      printT3CodeStreamEvent(receipt, false);
      expect(log).toHaveBeenCalledWith(expect.stringContaining("T3 Code thread t1: admitted"));
    } finally {
      log.mockRestore();
    }
  });

  it("reads thread lists", () => {
    expect(parseT3ThreadList(`${JSON.stringify([{ threadId: "t1", title: "A" }, { nope: 1 }])}\n`)).toEqual([{ threadId: "t1", title: "A" }]);
    expect(parseT3ThreadList("[]\n")).toEqual([]);
    expect(parseT3ThreadList("error\n")).toBeNull();
  });

  it("classifies the CLI's error messages", () => {
    expect(isT3ServerUnavailable("No running T3 Code server uses /home/u/.t3. Start T3 Code, then retry.")).toBe(true);
    expect(isT3ServerUnavailable("No running M3 Code server uses /home/u/.local/share/m3code-native.")).toBe(true);
    expect(isT3ServerUnavailable("Could not reach the T3 Code server at http://127.0.0.1:3773.")).toBe(false);
    expect(isT3ProjectNotFound("No T3 Code project matches '/w'. Pass a project id or a path inside a project.")).toBe(true);
    expect(isT3ProjectNotFound("No M3 Code project matches '/w'. Pass a project id or a path inside a project.")).toBe(true);
    expect(isT3ThreadNotFound("Thread abc was not found.")).toBe(true);
    expect(isT3ThreadNotFound("'x y' is not a thread id.")).toBe(true);
    expect(isT3ThreadNotFound("Thread abc stopped with status failed")).toBe(false);
  });

  it.each(["Canicode", "M3"])("recognizes %s admission errors, not generic transport failures", (brand) => {
    expect(isPaperclipAdmissionDaemonError(`The ${brand} daemon rejected the Paperclip launch admission.`)).toBe(true);
    expect(isPaperclipAdmissionDaemonError(`The running ${brand} daemon does not enforce Paperclip launch admission.`)).toBe(true);
    expect(isPaperclipAdmissionDaemonError(`${brand} MCP endpoint responded with HTTP 403.`)).toBe(false);
  });
});
