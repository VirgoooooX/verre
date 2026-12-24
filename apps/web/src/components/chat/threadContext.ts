import { createContext, useContext } from "react";

/** The working directory of the thread being rendered, for showing paths relative to it. */
export const ThreadCwdContext = createContext<string | null>(null);

export const useThreadCwd = () => useContext(ThreadCwdContext);

/** The real native member that produced this timeline row, not a model name or active Handoff member. */
export const NativeImageThreadContext = createContext<string | null>(null);
export const useNativeImageThread = () => useContext(NativeImageThreadContext);

/** Nothing observes a call that outlived its turn once its session is gone, so one still marked in
 * progress at or before this ordinal has an unknown outcome. */
export const UnobservedCallsContext = createContext(-1);

export const useUnobservedBefore = () => useContext(UnobservedCallsContext);
