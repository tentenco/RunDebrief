// @vitest-environment jsdom

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MarkdownContent } from "./MarkdownContent";

describe("MarkdownContent", () => {
  it("renders GFM structure and highlights fenced code", () => {
    const { container } = render(
      <MarkdownContent
        markdown={[
          "# Release gate",
          "",
          "- preserve context",
          "- verify output",
          "",
          "| Gate | State |",
          "| --- | --- |",
          "| Build | ~~pending~~ passed |",
          "",
          "```ts",
          "const ready = true;",
          "```",
        ].join("\n")}
      />,
    );

    expect(
      screen.getByRole("heading", { name: "Release gate" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("list")).toBeInTheDocument();
    expect(screen.getByRole("table")).toBeInTheDocument();
    expect(screen.getByText("pending").tagName).toBe("DEL");
    expect(container.querySelector(".hljs-keyword")).toHaveTextContent("const");
    expect(screen.getByText("ts")).toBeInTheDocument();
  });

  it("blocks raw HTML, remote images, and in-webview links", () => {
    const { container } = render(
      <MarkdownContent
        markdown={[
          '<script data-secret="true">alert("no")</script>',
          '<img src="https://tracker.invalid/raw.png" alt="raw tracker">',
          "![diagram](https://tracker.invalid/diagram.png)",
          "[Open external docs](https://example.com/docs)",
        ].join("\n\n")}
      />,
    );

    expect(container.querySelector("script")).not.toBeInTheDocument();
    expect(container.querySelector("img")).not.toBeInTheDocument();
    expect(container.querySelector("a")).not.toBeInTheDocument();
    expect(container.querySelector("[src]")).not.toBeInTheDocument();
    expect(container.querySelector("[href]")).not.toBeInTheDocument();
    expect(screen.getByText("圖片已封鎖：diagram")).toBeInTheDocument();
    expect(screen.getByText(/Open external docs/)).toBeInTheDocument();
    expect(
      screen.getByRole("note", { name: "外部連結已停用" }),
    ).toBeInTheDocument();
  });

  it("opens only safe absolute web links through the supplied native action", () => {
    const onOpenExternalLink = vi.fn();
    render(
      <MarkdownContent
        markdown={[
          "[Open docs](https://example.com/docs?q=debrief#gate)",
          "[Local file](file:///Users/demo/.debrief/config.json)",
          "[Credential URL](https://user:secret@example.com/private)",
        ].join("\n\n")}
        onOpenExternalLink={onOpenExternalLink}
      />,
    );

    const docs = screen.getByRole("link", { name: "Open docs" });
    expect(docs).toHaveAttribute(
      "href",
      "https://example.com/docs?q=debrief#gate",
    );
    expect(docs).toHaveAttribute("target", "_blank");
    expect(docs).toHaveAttribute("rel", "noopener noreferrer");
    fireEvent.click(docs);
    expect(onOpenExternalLink).toHaveBeenCalledWith(
      "https://example.com/docs?q=debrief#gate",
    );
    expect(screen.getAllByRole("note", { name: "外部連結已停用" })).toHaveLength(2);
  });

  it("copies the exact highlighted fenced-code text and confirms completion", async () => {
    const code = ["const nested = {", "  ready: true,", "};", ""].join("\n");
    render(
      <MarkdownContent markdown={["```typescript", code, "```"].join("\n")} />,
    );

    const copy = screen.getByRole("button", { name: "複製程式碼" });
    copy.focus();
    fireEvent.keyDown(copy, { key: "Enter" });
    fireEvent.click(copy);

    await waitFor(() =>
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith(code),
    );
    expect(copy).toHaveFocus();
    expect(
      screen.getByRole("button", { name: "已複製" }),
    ).toBeInTheDocument();
    expect(screen.getByText("ts")).toBeInTheDocument();
  });

  it("uses localized code fallback labels for unknown or missing languages", () => {
    render(
      <MarkdownContent
        markdown={["```ruby", "puts 'ready'", "```", "", "```", "plain", "```"].join(
          "\n",
        )}
      />,
    );

    expect(screen.getAllByText("程式碼")).toHaveLength(2);
    expect(
      screen.getAllByRole("button", { name: "複製程式碼" }),
    ).toHaveLength(2);
  });

  it("reports clipboard failures without changing the rendered code", async () => {
    vi.mocked(navigator.clipboard.writeText).mockRejectedValueOnce(
      new Error("denied"),
    );
    const { container } = render(
      <MarkdownContent markdown={"```json\n{\"ready\":true}\n```"} />,
    );

    fireEvent.click(screen.getByRole("button", { name: "複製程式碼" }));

    expect(
      await screen.findByRole("button", { name: "無法複製程式碼" }),
    ).toBeInTheDocument();
    expect(container.querySelector("pre code")).toHaveTextContent(
      '{"ready":true}',
    );
    expect(screen.getByText("json")).toBeInTheDocument();
  });

  it("clears copied-state timers when a code block unmounts", async () => {
    const clearTimeout = vi.spyOn(window, "clearTimeout");
    const { unmount } = render(
      <MarkdownContent markdown={"```bash\npnpm test\n```"} />,
    );

    fireEvent.click(screen.getByRole("button", { name: "複製程式碼" }));
    await screen.findByRole("button", { name: "已複製" });
    unmount();

    expect(clearTimeout).toHaveBeenCalled();
    clearTimeout.mockRestore();
  });
});


describe("code copy source ownership", () => {
  afterEach(() => vi.useRealTimers());
  it("does not label updated code B copied when pending code A finishes", async () => {
    let resolve!: () => void;
    vi.mocked(navigator.clipboard.writeText).mockImplementationOnce(() => new Promise<void>(settle => { resolve = settle; }));
    const { rerender } = render(<MarkdownContent markdown={"```ts\nconst value = 'A';\n```"} />);
    fireEvent.click(screen.getByRole("button", { name: "複製程式碼" }));
    rerender(<MarkdownContent markdown={"```ts\nconst value = 'B';\n```"} />);
    await act(async () => resolve());
    expect(screen.queryByRole("button", { name: "已複製" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "複製程式碼" })).toBeEnabled();
  });
  it("retains failure beyond the success timer until explicit retry", async () => {
    vi.useFakeTimers();
    vi.mocked(navigator.clipboard.writeText).mockRejectedValueOnce(new Error("PRIVATE_CLIPBOARD_ERROR")).mockResolvedValue(undefined);
    render(<MarkdownContent markdown={"```ts\nconst value = 'A';\n```"} />);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "複製程式碼" })));
    expect(screen.getByRole("button", { name: "無法複製程式碼" })).toBeEnabled();
    await act(async () => vi.advanceTimersByTime(5000));
    expect(screen.getByRole("button", { name: "無法複製程式碼" })).toBeEnabled();
    expect(document.body).not.toHaveTextContent("PRIVATE_CLIPBOARD_ERROR");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "無法複製程式碼" })));
    expect(screen.getByRole("button", { name: "已複製" })).toBeEnabled();
  });
  it("deduplicates pending activation across A to B to A and preserves the focused control", async () => {
    let resolve!: () => void;
    vi.mocked(navigator.clipboard.writeText).mockClear().mockImplementationOnce(() => new Promise<void>(settle => { resolve = settle; })).mockResolvedValue(undefined);
    const markdown = (value: string) => "```ts\n" + value + "\n```";
    const { rerender } = render(<MarkdownContent markdown={markdown("A")} />);
    const button = screen.getByRole("button", { name: "複製程式碼" });
    button.focus();
    fireEvent.click(button); fireEvent.click(button);
    expect(button).toHaveFocus();
    expect(button).toHaveAttribute("aria-disabled", "true");
    rerender(<MarkdownContent markdown={markdown("B")} />);
    fireEvent.click(button);
    rerender(<MarkdownContent markdown={markdown("A")} />);
    expect(navigator.clipboard.writeText).toHaveBeenCalledTimes(1);
    await act(async () => resolve());
    expect(screen.queryByRole("button", { name: "已複製" })).not.toBeInTheDocument();
    expect(button).toHaveAttribute("aria-disabled", "false");
    await act(async () => fireEvent.click(button));
    expect(navigator.clipboard.writeText).toHaveBeenNthCalledWith(2, "A");
    expect(button).toHaveTextContent("已複製");
  });
  it("does not schedule copied feedback after an in-flight block unmounts", async () => {
    let resolve!: () => void;
    vi.mocked(navigator.clipboard.writeText).mockImplementationOnce(() => new Promise<void>(settle => { resolve = settle; }));
    const timer = vi.spyOn(window, "setTimeout");
    const { unmount } = render(<MarkdownContent markdown={"```ts\nA\n```"} />);
    fireEvent.click(screen.getByRole("button", { name: "複製程式碼" }));
    unmount();
    await act(async () => resolve());
    expect(timer.mock.calls.filter(call => call[1] === 1600)).toHaveLength(0);
    timer.mockRestore();
  });
  it("clears failure when source changes and keeps success feedback temporary", async () => {
    vi.useFakeTimers();
    vi.mocked(navigator.clipboard.writeText).mockRejectedValueOnce(new Error("denied")).mockResolvedValue(undefined);
    const { rerender } = render(<MarkdownContent markdown={"```ts\nA\n```"} />);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "複製程式碼" })));
    expect(screen.getByRole("button", { name: "無法複製程式碼" })).toBeInTheDocument();
    rerender(<MarkdownContent markdown={"```ts\nB\n```"} />);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "複製程式碼" })));
    expect(screen.getByRole("button", { name: "已複製" })).toBeInTheDocument();
    await act(async () => vi.advanceTimersByTime(1600));
    expect(screen.getByRole("button", { name: "複製程式碼" })).toBeInTheDocument();
  });

});
