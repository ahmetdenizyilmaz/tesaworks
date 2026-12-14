import { expect, it } from 'vitest';
import { ensurePanelAtLevel, removePanelsFromWorkspace, useGroupStore } from '../../store/groupStore';
import { useLayoutStore } from '../../store/layoutStore';
import { wrappedSession } from './session';

it('retains a Wrapped job across navigation and moves and cancels it on actual close', async () => {
  const groups = useGroupStore.getState;
  const layout = useLayoutStore.getState;
  const group = groups().createGroup(null, 'Development');
  ensurePanelAtLevel(group, null, 'group');
  const id = layout().addWidgetPanel('wrapped');
  const session = wrappedSession(id);
  const control = new AbortController();
  session.operation = control;
  session.store.setState({ lang: 'tr', aspect: '9:16', busy: 'video', index: 2, progress: 36 });

  groups().enterGroup(group);
  groups().commitEnterGroup();
  await Promise.resolve();
  expect(layout().tabOrder).not.toContain(id);
  expect(control.signal.aborted).toBe(false);
  groups().exitGroup();
  expect(wrappedSession(id)).toBe(session);

  groups().movePanelToLevel(id, group);
  await Promise.resolve();
  expect(wrappedSession(id).store.getState()).toMatchObject({
    lang: 'tr', aspect: '9:16', busy: 'video', index: 2, progress: 36,
  });
  expect(control.signal.aborted).toBe(false);
  removePanelsFromWorkspace([id]);
  await Promise.resolve();
  expect(control.signal.aborted).toBe(true);
  expect(wrappedSession(id).store.getState()).toMatchObject({ lang: 'en', busy: null, index: 0 });
});
