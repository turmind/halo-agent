import { beforeEach, describe, expect, it, vi } from 'vitest'
import { PREFS_SEEDED_PREFIX, readPref, seedPrefs, writePref } from '../src/shared/workspace-pref'
import { useProjectStore } from '../src/shared/stores/project-store'

/** Contract: a workspace opened for the first time copies the latest values
 *  set anywhere (the bare keys), and from then on reads only its own. A change
 *  goes to its own key and the bare one, each only if it differs. */
const KEY = 'halo_session_sidebar_width'
const open = (id: string) => { seedPrefs(id); useProjectStore.getState().openFolder(id) }
beforeEach(() => { localStorage.clear(); vi.restoreAllMocks(); useProjectStore.setState({ activeProject: null }) })

describe('workspace preferences', () => {
  it('starts a new workspace from the latest values, then keeps them apart', () => {
    localStorage.setItem(KEY, '200')
    open('/a')
    expect(readPref(KEY)).toBe('200')
    open('/b')
    writePref(KEY, '400')
    open('/a')
    expect(readPref(KEY)).toBe('200')
    open('/c')
    expect(readPref(KEY)).toBe('400')
  })

  it('leaves a workspace on the default when nothing was set before it was opened', () => {
    open('/a')
    open('/b')
    writePref('halo_explorer_layout', 'rows')
    open('/a')
    expect(readPref('halo_explorer_layout')).toBeNull()
  })

  it('copies once, and never over a value of its own', () => {
    localStorage.setItem(KEY, '200')
    localStorage.setItem(`${KEY}:/a`, '300')
    open('/a')
    expect(readPref(KEY)).toBe('300')
    expect(localStorage.getItem(`${PREFS_SEEDED_PREFIX}/a`)).toBe('1')
    const set = vi.spyOn(Storage.prototype, 'setItem')
    localStorage.removeItem(`${KEY}:/a`)
    open('/a')
    expect(set).not.toHaveBeenCalled()
    expect(readPref(KEY)).toBeNull()
  })

  it('uses the bare key alone while no workspace is open', () => {
    expect(readPref(KEY)).toBeNull()
    writePref(KEY, '300')
    expect(Object.keys(localStorage)).toEqual([KEY])
    expect(readPref(KEY)).toBe('300')
  })

  it('compares each key on its own before writing', () => {
    open('/a')
    writePref(KEY, '300')
    const set = vi.spyOn(Storage.prototype, 'setItem')
    writePref(KEY, '300')
    expect(set).not.toHaveBeenCalled()
    localStorage.setItem(KEY, '400') // another workspace, since
    set.mockClear()
    writePref(KEY, '300')
    expect(set.mock.calls).toEqual([[KEY, '300']])
  })
})
