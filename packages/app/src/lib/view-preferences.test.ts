// @vitest-environment jsdom

import { beforeEach, describe, expect, it } from "vitest";
import {
  PROJECT_SORT_KEY,
  THEME_PREFERENCE_KEY,
  readProjectSortPreference,
  readThemeMode,
  writeProjectSortPreference,
  writeThemeMode,
} from "./view-preferences";

describe("project sort preference", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("defaults to priority and accepts only supported sort modes", () => {
    expect(readProjectSortPreference(window.localStorage)).toBe("priority");

    window.localStorage.setItem(PROJECT_SORT_KEY, "usage-asc");
    expect(readProjectSortPreference(window.localStorage)).toBe("usage-asc");

    window.localStorage.setItem(PROJECT_SORT_KEY, "provider");
    expect(readProjectSortPreference(window.localStorage)).toBe("priority");
  });

  it("persists locally without turning storage failures into app failures", () => {
    writeProjectSortPreference(window.localStorage, "activity-desc");
    expect(window.localStorage.getItem(PROJECT_SORT_KEY)).toBe(
      "activity-desc",
    );

    const unavailableStorage = {
      getItem: () => {
        throw new Error("unavailable");
      },
      setItem: () => {
        throw new Error("unavailable");
      },
    } as unknown as Storage;

    expect(readProjectSortPreference(unavailableStorage)).toBe("priority");
    expect(() =>
      writeProjectSortPreference(unavailableStorage, "usage-desc"),
    ).not.toThrow();
  });

  it("reads and writes explicit light/dark theme modes and clears storage for system", () => {
    expect(readThemeMode(window.localStorage)).toBe("system");
    writeThemeMode(window.localStorage, "dark");
    expect(window.localStorage.getItem(THEME_PREFERENCE_KEY)).toBe("dark");
    expect(readThemeMode(window.localStorage)).toBe("dark");
    writeThemeMode(window.localStorage, "light");
    expect(readThemeMode(window.localStorage)).toBe("light");
    writeThemeMode(window.localStorage, "system");
    expect(window.localStorage.getItem(THEME_PREFERENCE_KEY)).toBeNull();
    expect(readThemeMode(window.localStorage)).toBe("system");
  });
});
