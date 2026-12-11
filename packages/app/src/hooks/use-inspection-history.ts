import { useCallback, useEffect, useRef, useState } from "react";

interface VisitState { ids: number[]; cursor: number }
interface NamedProject { id: number; name: string }
export function useInspectionHistory(repository: unknown, projects: readonly NamedProject[]) {
  const [state, setState] = useState<VisitState>({ ids: [], cursor: -1 });
  const [pending, setPending] = useState(false);
  const stateRef = useRef(state);
  const repositoryRef = useRef(repository);
  const ownedRepository = useRef(repository);
  const projectsRef = useRef(projects);
  const generation = useRef(0);
  const active = useRef(false);
  const intent = useRef<{ id: number; index?: number; generation: number } | null>(null);
  repositoryRef.current = repository;
  projectsRef.current = projects;
  if (ownedRepository.current !== repository) { active.current = false; intent.current = null; generation.current += 1; }
  useEffect(() => {
    ownedRepository.current = repository;
    active.current = true;
    generation.current += 1;
    intent.current = null;
    stateRef.current = { ids: [], cursor: -1 };
    setState(stateRef.current);
    setPending(false);
    return () => { active.current = false; generation.current += 1; intent.current = null; };
  }, [repository]);
  const cancel = useCallback(() => {
    if (!active.current || repositoryRef.current !== repository) return;
    generation.current += 1;
    intent.current = null;
    setPending(false);
  }, [repository]);
  const begin = useCallback((id: number, index?: number) => {
    if (!active.current || repositoryRef.current !== repository) return { current: () => false, settle: () => undefined };
    const token = ++generation.current;
    intent.current = { id, index, generation: token };
    setPending(true);
    const current = () => active.current && repositoryRef.current === repository && generation.current === token && projectsRef.current.some(project => project.id === id);
    return { current, settle: () => {
      // Failed loads clear busy ownership but retain this intent for an explicit refresh retry.
      if (active.current && repositoryRef.current === repository && generation.current === token) setPending(false);
    } };
  }, [repository]);
  const displayed = useCallback((id: number) => {
    const request = intent.current;
    if (!active.current || repositoryRef.current !== repository || !request || request.id !== id || request.generation !== generation.current || !projectsRef.current.some(project => project.id === id)) return;
    const previous = stateRef.current;
    let next: VisitState;
    if (request.index !== undefined && previous.ids[request.index] === id) next = { ...previous, cursor: request.index };
    else if (previous.ids[previous.cursor] === id) next = previous;
    else {
      const ids = [...previous.ids.slice(0, previous.cursor + 1), id].slice(-20);
      next = { ids, cursor: ids.length - 1 };
    }
    intent.current = null;
    stateRef.current = next;
    setState(next);
    setPending(false);
  }, [repository]);
  const target = (direction: -1 | 1) => {
    if (ownedRepository.current !== repository) return null;
    for (let index = state.cursor + direction; index >= 0 && index < state.ids.length; index += direction) {
      const project = projects.find(candidate => candidate.id === state.ids[index]);
      if (project) return { project, index };
    }
    return null;
  };
  return { previous: target(-1), next: target(1), pending, begin, displayed, cancel };
}
