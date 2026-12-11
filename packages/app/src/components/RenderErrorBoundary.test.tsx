// @vitest-environment jsdom

import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { reportRuntimeError } from "../data/runtime-diagnostics";
import { ErrorBoundary, type RenderFallbackProps } from "./RenderErrorBoundary";

vi.mock("../data/runtime-diagnostics", () => ({
  reportRuntimeError: vi.fn(),
}));

const rawSentinel = "RAW_RENDER_FAILURE_SENTINEL";

function ThrowRender(): never {
  throw new Error(rawSentinel);
}

beforeEach(() => {
  vi.mocked(reportRuntimeError).mockReset();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("ErrorBoundary", () => {
  it("reports render failures without exposing the raw error to fallback UI", () => {
    let fallbackProps: RenderFallbackProps | undefined;

    render(
      <ErrorBoundary
        resetKey="initial"
        renderFallback={(props) => {
          fallbackProps = props;
          return <p>Something went wrong.</p>;
        }}
      >
        <ThrowRender />
      </ErrorBoundary>,
    );

    expect(screen.getByText("Something went wrong.")).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(rawSentinel);
    expect(Object.keys(fallbackProps ?? {})).toEqual(["reset"]);
    expect(reportRuntimeError).toHaveBeenCalledOnce();
    expect(reportRuntimeError).toHaveBeenCalledWith(expect.any(Error));
  });

  it("lets the fallback reset and render the child again", () => {
    let shouldThrow = true;

    function RecoverableChild() {
      if (shouldThrow) throw new Error(rawSentinel);
      return <p>Recovered child</p>;
    }

    render(
      <ErrorBoundary
        resetKey="stable"
        renderFallback={({ reset }) => (
          <button
            type="button"
            onClick={() => {
              shouldThrow = false;
              reset();
            }}
          >
            Retry
          </button>
        )}
      >
        <RecoverableChild />
      </ErrorBoundary>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    expect(screen.getByText("Recovered child")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Retry" }),
    ).not.toBeInTheDocument();
  });

  it("clears a failure when resetKey changes", () => {
    let shouldThrow = true;

    function RecoverableChild() {
      if (shouldThrow) throw new Error(rawSentinel);
      return <p>Reset by key</p>;
    }

    const view = render(
      <ErrorBoundary
        resetKey="first"
        renderFallback={() => <p>Fallback</p>}
      >
        <RecoverableChild />
      </ErrorBoundary>,
    );

    expect(screen.getByText("Fallback")).toBeInTheDocument();
    shouldThrow = false;
    view.rerender(
      <ErrorBoundary
        resetKey="second"
        renderFallback={() => <p>Fallback</p>}
      >
        <RecoverableChild />
      </ErrorBoundary>,
    );

    expect(screen.getByText("Reset by key")).toBeInTheDocument();
  });

  it("contains a repeated throw after fallback reset without looping", () => {
    render(
      <ErrorBoundary
        resetKey="stable"
        renderFallback={({ reset }) => (
          <button type="button" onClick={reset}>
            Retry contained failure
          </button>
        )}
      >
        <ThrowRender />
      </ErrorBoundary>,
    );

    expect(reportRuntimeError).toHaveBeenCalledTimes(1);
    fireEvent.click(
      screen.getByRole("button", { name: "Retry contained failure" }),
    );

    expect(
      screen.getByRole("button", { name: "Retry contained failure" }),
    ).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(rawSentinel);
    expect(reportRuntimeError).toHaveBeenCalledTimes(2);
  });
});
