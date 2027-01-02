/* Account view — single page that centralises user-level defaults and
   non-secret server overrides. Reached via the top-bar avatar (#/account).

   Form pattern follows src/modals/profile-drawer.tsx: local state mirrors
   the slice, edits stay local until Save dispatches the thunk that PUTs to
   the server and re-hydrates the slice. */

import { useEffect, useMemo, useRef, useState } from 'react';
import { SectionLabel, MixedHeading, PrimaryButton, Checkbox } from '../components/primitives';
import type {
  BackupSnapshot,
  ConfigGroup,
  LibraryBook,
  UserSettings,
  UserSettingsPatch,
} from '../lib/types';
import type { ThemePreference } from '../lib/use-theme';
import { api } from '../lib/api';
import { ConfirmDialog } from '../modals/confirm-dialog';
import { UpgradeCard } from '../components/upgrade-card';
import { selectLibraryRows, libraryActions } from '../store/library-slice';
import { useAppDispatch, useAppSelector } from '../store';
import { uiActions } from '../store/ui-slice';
import { bookMetaActions } from '../store/book-meta-slice';
import {
  DAMAGED_RESTORE_ANALYSIS_NOTE,
  libraryRowKey,
  NO_SNAPSHOT_NOTE,
  OTHER_IMPORT_MARK,
  OTHER_IMPORT_WARNING,
  restoreSnapshotLabel,
} from '../components/library/library-status-ui';
import { fetchAccountSettings, saveAccountSettings } from '../store/account-slice';
import {
  settingsActions,
  type KeyboardActionId,
  type TextScale,
  AUTOSAVE_DEBOUNCE_MIN_MS,
  AUTOSAVE_DEBOUNCE_MAX_MS,
  SKIP_SEC_MIN,
  SKIP_SEC_MAX,
} from '../store/settings-slice';
import { formatKeyLabel, normalizeKeyEvent } from '../lib/keybindings';
import { FieldRow, ReadOnlyRow } from '../components/account-forms';
import { SettingsAccordion, SettingsSection } from '../components/settings/settings-accordion';

/* Synthetic ConfigGroup descriptors for account sections — these are not
   registry knobs, so overriddenCount is always 0 and there's no reset. */
function acctGroup(id: string, label: string, help: string): ConfigGroup {
  return { id, label, help, risk: 'low', collapsedByDefault: false };
}

export function AccountView() {
  const dispatch = useAppDispatch();
  const account = useAppSelector((s) => s.account);
  const saveConfirmTimeoutRef = useRef<NodeJS.Timeout | null>(null);

  /* Local form state — initialised from the slice and re-synced when the
     slice rehydrates (after Save or after the boot-time fetch lands). The
     workspaceDirOverride field is tracked separately so an "edited but not
     saved" diff can render the restart-required badge. */
  const [displayName, setDisplayName] = useState(account.displayName);
  const [workspaceDirOverride, setWorkspaceDirOverride] = useState<string>(
    account.workspaceDirOverride ?? '',
  );
  const [minorCastMinLines, setMinorCastMinLines] = useState<number>(account.minorCastMinLines);
  const [coverPickerDefaultTab, setCoverPickerDefaultTab] = useState<
    NonNullable<UserSettings['coverPickerDefaultTab']>
  >(account.coverPickerDefaultTab ?? 'search');
  const [defaultThemePreference, setDefaultThemePreference] = useState<ThemePreference>(
    account.defaultThemePreference ?? 'system',
  );
  /* srv-2 — per-book state.json auto-backup preferences. */
  const [backupEnabled, setBackupEnabled] = useState<boolean>(account.backupEnabled ?? true);
  const [backupCadence, setBackupCadence] = useState<'daily' | 'weekly'>(
    account.backupCadence ?? 'daily',
  );
  const [backupRetention, setBackupRetention] = useState<number>(account.backupRetention ?? 14);
  const themeOverride = useAppSelector((s) => s.ui.themeOverride);
  const [showSaved, setShowSaved] = useState(false);

  useEffect(() => {
    setDisplayName(account.displayName);
    setWorkspaceDirOverride(account.workspaceDirOverride ?? '');
    setMinorCastMinLines(account.minorCastMinLines);
    setCoverPickerDefaultTab(account.coverPickerDefaultTab ?? 'search');
    setDefaultThemePreference(account.defaultThemePreference ?? 'system');
    setBackupEnabled(account.backupEnabled ?? true);
    setBackupCadence(account.backupCadence ?? 'daily');
    setBackupRetention(account.backupRetention ?? 14);
  }, [
    account.hydrated,
    account.displayName,
    account.workspaceDirOverride,
    account.minorCastMinLines,
    account.coverPickerDefaultTab,
    account.defaultThemePreference,
    account.backupEnabled,
    account.backupCadence,
    account.backupRetention,
  ]);

  /* Clean up the save-confirmation timeout if the component unmounts before
     it fires. This prevents a "setState on unmounted component" warning. */
  useEffect(() => {
    return () => {
      if (saveConfirmTimeoutRef.current !== null) {
        clearTimeout(saveConfirmTimeoutRef.current);
      }
    };
  }, []);

  /* Persisted override vs draft. The "Restart required" badge fires the
     instant the user changes the override away from the persisted value —
     even before Save — because the server is still running with the old
     value. */
  const persistedOverride = account.workspaceDirOverride ?? '';
  const workspaceDirty = workspaceDirOverride !== persistedOverride;

  const dirty = useMemo(() => {
    return (
      displayName !== account.displayName ||
      minorCastMinLines !== account.minorCastMinLines ||
      coverPickerDefaultTab !== (account.coverPickerDefaultTab ?? 'search') ||
      defaultThemePreference !== (account.defaultThemePreference ?? 'system') ||
      workspaceDirty
    );
  }, [
    displayName,
    minorCastMinLines,
    coverPickerDefaultTab,
    defaultThemePreference,
    workspaceDirty,
    account,
  ]);

  const onSave = async () => {
    const patch: UserSettingsPatch = {
      displayName,
      workspaceDirOverride: workspaceDirOverride.trim() === '' ? null : workspaceDirOverride.trim(),
      minorCastMinLines,
      coverPickerDefaultTab,
      defaultThemePreference,
      backupEnabled,
      backupCadence,
      backupRetention,
    };
    const action = await dispatch(saveAccountSettings(patch));
    if (saveAccountSettings.fulfilled.match(action)) {
      setShowSaved(true);
      /* Clear any previous timeout to avoid stacking timers if Save is called
         multiple times before the first timeout completes. */
      if (saveConfirmTimeoutRef.current !== null) {
        clearTimeout(saveConfirmTimeoutRef.current);
      }
      saveConfirmTimeoutRef.current = setTimeout(() => setShowSaved(false), 2400);
    }
  };

  const saving = account.status === 'saving';

  /* Hydration gate: until the server payload lands, rendering the form
     would silently show the FRONTEND_ACCOUNT_DEFAULTS instead of the
     user's persisted choices — we used to mislead users into thinking
     their saved value got reset (it hadn't; the backend was just down).
     Block the form on the unhydrated states and surface the actual
     reason. Once the slice has hydrated at least once (initial fetch or
     a successful save), keep rendering the form even on subsequent
     errors so a save failure doesn't blow the form away. */
  /* #3625 — an unreadable settings file answers 200 with the built-in defaults
     and `settingsFileUnreadable`, which marks the slice hydrated; rendering the
     form then would let Save write those defaults over the real file once the
     lock clears. Treat it as unhydrated, with its own reason. */
  if (!account.hydrated || account.settingsFileUnreadable) {
    return (
      <div className="max-w-[960px] mx-auto px-6 py-10">
        <div className="mb-8">
          <SectionLabel>Account</SectionLabel>
          <div className="mt-4">
            <MixedHeading regular="Your" bold="defaults" level="h1" />
          </div>
        </div>
        {account.settingsFileUnreadable ? (
          <section
            role="alert"
            className="rounded-2xl border border-rose-200 bg-rose-50 p-6 shadow-card"
          >
            <h2 className="text-base font-semibold text-rose-900">
              Your settings can't be read right now
            </h2>
            <p className="mt-2 text-sm text-rose-900/85">
              The settings file is locked or unreadable, so the form is hidden — it would show
              built-in defaults instead of your saved values, and saving them would overwrite your
              real settings. Close any program that might be locking{' '}
              <code className="font-mono">user-settings.json</code>, then retry.
            </p>
            <div className="mt-4">
              <PrimaryButton
                variant="dark"
                icon={false}
                onClick={() => {
                  void dispatch(fetchAccountSettings());
                }}
              >
                Retry
              </PrimaryButton>
            </div>
          </section>
        ) : account.status === 'error' ? (
          <section
            role="alert"
            className="rounded-2xl border border-rose-200 bg-rose-50 p-6 shadow-card"
          >
            <h2 className="text-base font-semibold text-rose-900">Couldn't load your settings</h2>
            <p className="mt-2 text-sm text-rose-900/85">
              The analysis backend at <code className="font-mono">/api/user/settings</code> isn't
              reachable. Your saved choices are still on disk in{' '}
              <code className="font-mono">server/user-settings.json</code> — the form is hidden so
              it doesn't render the built-in defaults as if they were your saved values.
            </p>
            <p className="mt-2 text-xs text-rose-900/70">
              Start the server with{' '}
              <code className="font-mono">cd server &amp;&amp; npm run dev</code>, then retry.
            </p>
            {account.error && (
              <p className="mt-3 text-xs font-mono text-rose-900/70 break-all">{account.error}</p>
            )}
            <div className="mt-4">
              <PrimaryButton
                variant="dark"
                icon={false}
                onClick={() => {
                  void dispatch(fetchAccountSettings());
                }}
              >
                Retry
              </PrimaryButton>
            </div>
          </section>
        ) : (
          <p className="text-sm text-ink/60">Loading your settings…</p>
        )}
      </div>
    );
  }

  return (
    <div className="max-w-[1200px] mx-auto px-6 py-10">
      <div className="mb-8">
        <SectionLabel>Account</SectionLabel>
        <div className="mt-4">
          <MixedHeading regular="Your" bold="defaults" level="h1" />
        </div>
        <p className="mt-3 text-ink/60 max-w-xl">
          Workspace-wide preferences. Defaults seed new books — once you pick a model for a specific
          book, that choice sticks for that book.
        </p>
      </div>

      <div className="space-y-6">
        <UpgradeCard />

        <SettingsAccordion
          sections={[
            { id: 'acct-profile', label: 'Profile', risk: 'low' },
            { id: 'acct-cast-analysis', label: 'Cast analysis', risk: 'low' },
            { id: 'acct-covers', label: 'Covers', risk: 'low' },
            { id: 'acct-appearance', label: 'Appearance', risk: 'low' },
            { id: 'acct-backups', label: 'Backups', risk: 'low' },
            { id: 'acct-workspace', label: 'Workspace', risk: 'low' },
            { id: 'acct-device-local', label: 'Device-local', risk: 'low' },
            { id: 'acct-models', label: 'Models & engines', risk: 'low' },
            { id: 'acct-advanced', label: 'Advanced configuration', risk: 'low' },
            { id: 'acct-help', label: 'Help & troubleshooting', risk: 'low' },
            { id: 'acct-stats', label: 'Listening stats', risk: 'low' },
            { id: 'acct-setup', label: 'First-run setup', risk: 'low' },
          ]}
        >
          <SettingsSection
            group={acctGroup(
              'acct-profile',
              'Profile',
              'How you appear in the top bar and the change log.',
            )}
            overriddenCount={0}
          >
            <FieldRow label="Display name">
              <input
                type="text"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                placeholder="Your name"
                className="w-full px-3 py-2 rounded-xl border border-ink/15 bg-white text-sm text-ink focus:outline-hidden focus:ring-2 focus:ring-magenta/30"
              />
            </FieldRow>
          </SettingsSection>

          <SettingsSection
            group={acctGroup(
              'acct-cast-analysis',
              'Cast analysis',
              'How the analyzer decides which characters earn a dedicated voice profile vs. get folded into the generic Unknown male / Unknown female buckets.',
            )}
            overriddenCount={0}
          >
            <FieldRow
              label="Minor-cast threshold (sentences)"
              sublabel={
                'Characters with fewer than this many attributed sentences (each individual sentence the model assigns to that speaker counts as one — the same number shown as "Lines" on the cast roster, not word count) get folded into Unknown male / Unknown female at analysis time. Characters whose name begins with "Unknown" always fold regardless of this number. Set to 0 to disable the line-count trigger entirely. Default 3.'
              }
            >
              <input
                type="number"
                min={0}
                max={50}
                step={1}
                value={Number.isFinite(minorCastMinLines) ? minorCastMinLines : 3}
                onChange={(e) => {
                  const parsed = parseInt(e.target.value, 10);
                  /* Clamp to schema [0, 50] so the Save round-trip never
                     tips into a 400 on a user fat-finger. */
                  if (Number.isFinite(parsed)) {
                    setMinorCastMinLines(Math.max(0, Math.min(50, parsed)));
                  }
                }}
                className="w-32 px-3 py-2 rounded-xl border border-ink/15 bg-white text-sm text-ink focus:outline-hidden focus:ring-2 focus:ring-magenta/30"
              />
            </FieldRow>
          </SettingsSection>

          <SettingsSection
            group={acctGroup(
              'acct-covers',
              'Covers',
              'How the cover picker opens for new books. Plan 40 added local-disk upload alongside the OpenLibrary search.',
            )}
            overriddenCount={0}
          >
            <FieldRow
              label="Default cover picker tab"
              sublabel="Which tab opens first when you click 'Cover image' on a book. Search (the default) shows OpenLibrary candidates; Upload jumps straight to the file picker for users who routinely bring their own art."
            >
              <select
                value={coverPickerDefaultTab}
                onChange={(e) => setCoverPickerDefaultTab(e.target.value as 'search' | 'upload')}
                className="w-full px-3 py-2 rounded-xl border border-ink/15 bg-white text-sm text-ink focus:outline-hidden focus:ring-2 focus:ring-magenta/30"
              >
                <option value="search">Search OpenLibrary (default)</option>
                <option value="upload">Upload local</option>
              </select>
            </FieldRow>
          </SettingsSection>

          <SettingsSection
            group={acctGroup(
              'acct-appearance',
              'Appearance',
              'How the app looks. The sun/moon toggle in the top bar is a device-only override; this picker sets the default that any new device or fresh session inherits.',
            )}
            overriddenCount={0}
          >
            <FieldRow
              label="Default theme"
              sublabel="System follows your OS's dark/light setting at runtime and auto-flips at sundown. Light or Dark pins one regardless of OS. Changes here are server-persisted; the top-bar toggle's per-device override always wins until you clear it below."
            >
              <select
                value={defaultThemePreference}
                onChange={(e) => setDefaultThemePreference(e.target.value as ThemePreference)}
                data-testid="account-default-theme"
                className="w-full px-3 py-2 rounded-xl border border-ink/15 bg-white text-sm text-ink focus:outline-hidden focus:ring-2 focus:ring-magenta/30"
              >
                <option value="system">System (follows OS — default)</option>
                <option value="light">Light</option>
                <option value="dark">Dark</option>
              </select>
            </FieldRow>
            {themeOverride !== null && (
              <div
                data-testid="theme-override-pill"
                className="flex items-center justify-between gap-3 rounded-xl border border-magenta/30 bg-magenta/10 px-4 py-3"
              >
                <div className="text-xs text-ink/75">
                  <span className="font-semibold text-magenta">This device is overridden</span> —
                  the top-bar toggle is set to{' '}
                  <span className="font-mono text-ink">{themeOverride}</span>. Clear the override to
                  follow the account default again.
                </div>
                <PrimaryButton
                  variant="ghost"
                  icon={false}
                  onClick={() => dispatch(uiActions.clearThemeOverride())}
                >
                  Use account default
                </PrimaryButton>
              </div>
            )}
          </SettingsSection>

          <SettingsSection
            group={acctGroup(
              'acct-backups',
              'Backups',
              "Automatic snapshots of each book's details and chapters, so an accidental edit or a damaged file can be rolled back. Snapshots are kept in the .backups folder of your workspace, not in the book's own folder.",
            )}
            overriddenCount={0}
          >
            <FieldRow
              label="Automatic backups"
              sublabel="When on, the server takes a snapshot of each book's details and chapters at the cadence below, and keeps as many as you set. Turn off to take them yourself with 'Back up now'."
            >
              <Checkbox
                checked={backupEnabled}
                onChange={setBackupEnabled}
                data-testid="account-backup-enabled"
                label={
                  backupEnabled
                    ? 'Enabled — the server takes snapshots automatically.'
                    : 'Disabled — snapshots only when you click "Back up now".'
                }
              />
            </FieldRow>
            <FieldRow
              label="Cadence"
              sublabel="How often an automatic snapshot is taken when a book's state changes."
            >
              <select
                value={backupCadence}
                onChange={(e) => setBackupCadence(e.target.value as 'daily' | 'weekly')}
                data-testid="account-backup-cadence"
                className="w-full px-3 py-2 rounded-xl border border-ink/15 bg-white text-sm text-ink focus:outline-hidden focus:ring-2 focus:ring-magenta/30"
              >
                <option value="daily">Daily</option>
                <option value="weekly">Weekly</option>
              </select>
            </FieldRow>
            <FieldRow
              label="Retention (snapshots to keep)"
              sublabel="Older snapshots beyond this count are pruned. 1–365."
            >
              <input
                type="number"
                min={1}
                max={365}
                step={1}
                value={backupRetention}
                onChange={(e) => {
                  const parsed = parseInt(e.target.value, 10);
                  if (Number.isFinite(parsed)) {
                    /* Clamp to schema [1, 365] so Save can't 400 on a fat-finger. */
                    setBackupRetention(Math.max(1, Math.min(365, parsed)));
                  }
                }}
                data-testid="account-backup-retention"
                className="w-24 rounded-xl border border-ink/15 bg-white px-3 py-2 text-sm text-ink focus:outline-hidden focus:ring-2 focus:ring-magenta/30"
              />
            </FieldRow>
            <BackupRestoreSection />
          </SettingsSection>

          <SettingsSection
            group={acctGroup(
              'acct-workspace',
              'Workspace',
              account.workspaceSource === 'container'
                ? 'Where this machine keeps your library on disk.'
                : 'Where this machine keeps your library on disk. Changing it needs a server restart.',
            )}
            overriddenCount={0}
          >
            {account.workspaceSource === 'container' ? (
              <p className="text-sm text-ink/60">
                This folder is set by the container. To use another one, change CASTWRIGHT_WORKSPACE and run
                docker compose up -d.
              </p>
            ) : (
              <FieldRow
                label="Workspace directory override"
                sublabel="Absolute or relative-to-server/ path. Leave empty to use WORKSPACE_DIR from server/.env."
              >
                <input
                  type="text"
                  value={workspaceDirOverride}
                  onChange={(e) => setWorkspaceDirOverride(e.target.value)}
                  placeholder="(leave empty to use server/.env)"
                  className="w-full px-3 py-2 rounded-xl border border-ink/15 bg-white text-sm text-ink focus:outline-hidden focus:ring-2 focus:ring-magenta/30"
                />
                {workspaceDirty && (
                  <p className="mt-2 text-xs text-amber-800 bg-amber-100 rounded-full px-3 py-1 inline-block">
                    Restart the server to apply this change.
                  </p>
                )}
              </FieldRow>
            )}
            <ReadOnlyRow
              label="Active workspace root"
              value={account.workspaceRoot || '(unknown)'}
              sublabel={`Source: ${account.workspaceSource}`}
            />
          </SettingsSection>

          <AdvancedCard />

          {/* fs-23 — model setup (engines, installers, sidecar, analyzer split,
              server config) now lives in the Model Manager, reached from Admin.
              Button-only cards live INSIDE the accordion so the side-nav lists
              and scroll-links them too (id="cfg-section-<navId>"). */}
          <section
            id="cfg-section-acct-models"
            className="rounded-2xl border border-ink/10 bg-white p-6 shadow-card flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between"
          >
            <div>
              <h2 className="text-base font-semibold text-ink">Models &amp; engines</h2>
              <p className="mt-1 text-xs text-ink/60 max-w-prose">
                Installing models, picking the default Voice / analyzer engine, the Voice engine /
                Ollama URLs, and the Gemini key now live in the Model Manager.
              </p>
            </div>
            <button
              type="button"
              onClick={() => dispatch(uiActions.openModelManager())}
              data-testid="account-model-manager-pointer"
              className="shrink-0 min-h-[44px] fine-pointer:min-h-0 px-4 py-2 rounded-xl bg-ink text-canvas text-sm font-medium hover:bg-ink-soft"
            >
              Open Model Manager →
            </button>
          </section>

          <section
            id="cfg-section-acct-advanced"
            className="rounded-2xl border border-ink/10 bg-white p-6 shadow-card flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between"
          >
            <div>
              <h2 className="text-base font-semibold text-ink">Advanced configuration</h2>
              <p className="mt-1 text-xs text-ink/60 max-w-prose">
                Tune model, generation, and QA settings at your own risk.
              </p>
            </div>
            <button
              type="button"
              onClick={() => dispatch(uiActions.openAdvanced())}
              data-testid="account-advanced-pointer"
              className="shrink-0 min-h-[44px] fine-pointer:min-h-0 px-4 py-2 rounded-xl bg-ink text-canvas text-sm font-medium hover:bg-ink-soft"
            >
              Open Advanced settings →
            </button>
          </section>

          <section
            id="cfg-section-acct-help"
            className="rounded-2xl border border-ink/10 bg-white p-6 shadow-card flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between"
          >
            <div>
              <h2 className="text-base font-semibold text-ink">Help &amp; troubleshooting</h2>
              <p className="mt-1 text-xs text-ink/60 max-w-prose">
                FAQs, engine setup guides, and troubleshooting steps for common issues.
              </p>
            </div>
            <a
              href="#/help"
              data-testid="account-help-pointer"
              className="shrink-0 min-h-[44px] fine-pointer:min-h-0 px-4 py-2 rounded-xl bg-ink text-canvas text-sm font-medium hover:bg-ink-soft inline-flex items-center"
            >
              Open Help →
            </a>
          </section>

          <section
            id="cfg-section-acct-stats"
            className="rounded-2xl border border-ink/10 bg-white p-6 shadow-card flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between"
          >
            <div>
              <h2 className="text-base font-semibold text-ink">Listening stats</h2>
              <p className="mt-1 text-xs text-ink/60 max-w-prose">
                Your hours listened, current streak, and per-book progress across the library.
              </p>
            </div>
            <a
              href="#/stats"
              data-testid="account-stats-pointer"
              className="shrink-0 min-h-[44px] fine-pointer:min-h-0 px-4 py-2 rounded-xl bg-ink text-canvas text-sm font-medium hover:bg-ink-soft inline-flex items-center"
            >
              Open Listening stats →
            </a>
          </section>

          <section
            id="cfg-section-acct-setup"
            className="rounded-2xl border border-ink/10 bg-white p-6 shadow-card flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between"
          >
            <div>
              <h2 className="text-base font-semibold text-ink">First-run setup</h2>
              <p className="mt-1 text-xs text-ink/60 max-w-prose">
                Re-open the setup wizard to check model installation, workspace, and engine
                readiness.
              </p>
            </div>
            <button
              type="button"
              onClick={() => dispatch(uiActions.openSetup())}
              data-testid="account-rerun-setup"
              className="shrink-0 min-h-[44px] fine-pointer:min-h-0 px-4 py-2 rounded-xl bg-ink text-canvas text-sm font-medium hover:bg-ink-soft"
            >
              Re-run setup →
            </button>
          </section>
        </SettingsAccordion>

        <div className="flex items-center gap-4 px-6">
          <PrimaryButton variant={dirty ? 'dark' : 'ghost'} onClick={onSave} icon={false}>
            {saving ? 'Saving…' : 'Save changes'}
          </PrimaryButton>
          {showSaved && <span className="text-xs text-magenta font-semibold">Saved.</span>}
          {account.status === 'error' && account.error && (
            <span className="text-xs text-rose-700">{account.error}</span>
          )}
        </div>
      </div>
    </div>
  );
}

/* The book a list or restore is about. A damaged one also sends `idFromFolder` and `folder`
   (#7012): its id can be a healthy book's too. */
interface BackupTarget {
  key: string;
  bookId: string;
  damaged: boolean;
  idFromFolder?: boolean;
  folder?: string;
}

function backupTargetOf(book: LibraryBook): BackupTarget {
  const { bookId, idFromFolder, folder } = book;
  return {
    key: libraryRowKey(book),
    bookId,
    damaged: book.status === 'unreadable',
    idFromFolder,
    folder,
  };
}

/* srv-2 — Restore-from-backup picker. Picks a book from the library,
   lists its on-disk snapshots, and offers "Back up now" + per-snapshot
   "Restore" (confirm-gated). Feedback is inline text — the Account view
   has no toast surface. */
function BackupRestoreSection() {
  const dispatch = useAppDispatch();
  const books = useAppSelector(selectLibraryRows);
  /* `libraryRowKey` of the picked row: two rows can share a book id. */
  const [pickedKey, setPickedKey] = useState<string>('');
  const book = books.find((b) => libraryRowKey(b) === pickedKey);
  const target = book && backupTargetOf(book);
  const [snapshots, setSnapshots] = useState<BackupSnapshot[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  /* The marked snapshot the dialog is asking about. */
  const [asking, setAsking] = useState<{ target: BackupTarget; file: string } | null>(null);
  /* Read the library again; false when the row `key` is no longer in it, which also drops it
     from the picker. */
  const rereadLibrary = async (key: string): Promise<boolean> => {
    const refreshed = await api.getLibrary().catch(() => null);
    if (!refreshed) return true;
    dispatch(libraryActions.hydrate(refreshed));
    const stillThere = refreshed.authors
      .flatMap((a) => a.series.flatMap((series) => series.books))
      .some((b) => libraryRowKey(b) === key);
    if (!stillThere && picked.current === key) select('');
    return stillThere;
  };

  /* #7018 — nothing that answers for another book is shown: every book's swept snapshot has
     the same file name, so a row under the wrong book would still restore, unmarked. */
  const picked = useRef('');
  const latestRead = useRef(0);

  const loadSnapshots = async (of: BackupTarget | undefined, keepShownOnFailure = false) => {
    if ((of?.key ?? '') !== picked.current) return;
    const read = ++latestRead.current;
    if (!of) {
      setSnapshots([]);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const list = await (of.damaged
        ? api.listBookBackups(of.bookId, of.idFromFolder, of.folder)
        : api.listBookBackups(of.bookId));
      if (read === latestRead.current) setSnapshots(list);
    } catch (e) {
      /* After a failed restore the rows and its reason are worth more than this error. */
      if (read !== latestRead.current || keepShownOnFailure) return;
      /* Not the damaged book any more (#7012): the library says what it is now. */
      const gone =
        of.damaged && (e as { status?: number }).status === 404 && !(await rereadLibrary(of.key));
      if (read !== latestRead.current) return;
      setError(gone ? 'This book has changed. Pick it again.' : (e as Error).message);
      setSnapshots([]);
    } finally {
      if (read === latestRead.current) setLoading(false);
    }
  };

  const select = (key: string) => {
    picked.current = key;
    setPickedKey(key);
  };

  const onPickBook = (key: string) => {
    select(key);
    setAsking(null);
    setStatus(null);
    setError(null);
    const next = books.find((b) => libraryRowKey(b) === key);
    void loadSnapshots(next && backupTargetOf(next));
  };

  const onBackupNow = async () => {
    if (!target) return;
    setBusy(true);
    setStatus(null);
    setError(null);
    try {
      await api.backupBookNow(target.bookId);
      if (picked.current === target.key) setStatus('Backup created.');
      await loadSnapshots(target);
    } catch (e) {
      if (picked.current === target.key) setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const onRestore = (s: BackupSnapshot) => {
    if (!target) return;
    if (s.otherImport) {
      setAsking({ target, file: s.file });
      return;
    }
    if (
      !window.confirm(
        `Restore this book from "${s.file}"? The book's current details and chapters will be replaced.${target.damaged ? ` ${DAMAGED_RESTORE_ANALYSIS_NOTE}` : ''}`,
      )
    )
      return;
    void restore(target, s.file);
  };

  const restore = async (of: BackupTarget, file: string) => {
    const { key, bookId, damaged, idFromFolder, folder } = of;
    setBusy(true);
    setStatus(null);
    setError(null);
    let restored = false;
    let restoredId = bookId;
    try {
      try {
        const answer = await (damaged
          ? api.restoreBookBackup(bookId, file, idFromFolder, folder)
          : api.restoreBookBackup(bookId, file));
        /* A damaged book comes back under the snapshot's id (#7012). */
        restoredId = answer?.bookId ?? bookId;
        restored = true;
      } finally {
        /* Plan 289 (D7) — the restore rewrites state.json behind the slices a
           kept book still holds, so its next open reads it in full. Marked on a
           rejection too: a restore that landed but lost its response has an
           unknown outcome. */
        dispatch(bookMetaActions.markNeedsFullRead({ bookId: restoredId, libraryReread: true }));
        /* #7018 — the restore can change the book's import, and with it the marks. Not
           awaited: the result is shown at once. A damaged row that was restored is gone. */
        if (!damaged || !restored) void loadSnapshots(of, !restored);
      }
      if (picked.current === key) setStatus(`Restored from ${file}.`);
      /* srv-2 (#424) — a restore overwrites state.json, so the library's
         cached metadata (title, cover, chapter counts) may now be stale.
         Re-hydrate from the authoritative server scan so the library view
         reflects the restored state. */
      const refreshed = await api.getLibrary().catch(() => null);
      if (!refreshed) return;
      dispatch(libraryActions.hydrate(refreshed));
      if (damaged && picked.current === key) {
        select(restoredId);
        void loadSnapshots({ key: restoredId, bookId: restoredId, damaged: false });
      }
    } catch (e) {
      if (picked.current === key) setError((e as Error).message);
      if (!damaged) return;
      /* A failed restore can still have put the snapshot in place. */
      await rereadLibrary(key);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="block border-t border-ink/10 pt-4">
      <span className="block text-sm font-medium text-ink">Restore from backup</span>
      <span className="block text-xs text-ink/60 mt-0.5">
        Pick a book to list its snapshots, take a fresh one, or roll back to an earlier snapshot.
      </span>
      <div className="mt-2">
        <select
          value={pickedKey}
          onChange={(e) => onPickBook(e.target.value)}
          data-testid="account-backup-book-picker"
          className="w-full px-3 py-2 rounded-xl border border-ink/15 bg-white text-sm text-ink focus:outline-hidden focus:ring-2 focus:ring-magenta/30"
        >
          <option value="">Select a book…</option>
          {books.map((b) => {
            const damaged = b.status === 'unreadable';
            const closed = !damaged && b.idFromFolder;
            return (
              <option key={libraryRowKey(b)} value={libraryRowKey(b)} disabled={closed}>
                {damaged ? `${b.title} (damaged)` : closed ? `${b.title} (can't be opened)` : b.title}
              </option>
            );
          })}
        </select>
      </div>

      {target && !target.damaged && (
        <div className="mt-3 flex items-center gap-3">
          <PrimaryButton variant="dark" icon={false} onClick={onBackupNow}>
            {busy ? 'Working…' : 'Back up now'}
          </PrimaryButton>
        </div>
      )}

      {target && (
        <div className="mt-3 space-y-2">
          {loading ? (
            <p className="text-xs text-ink/60">Loading snapshots…</p>
          ) : snapshots.length === 0 ? (
            /* A refused list of a damaged book is not "no snapshot": the error says why. */
            target.damaged && error ? null : (
              <p className="text-xs text-ink/60">
                {target.damaged ? NO_SNAPSHOT_NOTE : 'No snapshots yet for this book.'}
              </p>
            )
          ) : (
            snapshots.map((s) => (
              <div
                key={s.file}
                data-testid="account-backup-snapshot"
                className="flex items-center justify-between gap-3 rounded-xl border border-ink/10 bg-ink/2 px-3 py-2"
              >
                <div className="min-w-0">
                  <div className="text-xs font-mono text-ink truncate">{s.file}</div>
                  <div className="text-[11px] text-ink/60">
                    {new Date(s.createdAt).toLocaleString()} · {Math.round(s.sizeBytes / 1024)} KB
                  </div>
                  {s.otherImport && (
                    <div className="text-xs font-semibold text-ink">{OTHER_IMPORT_MARK}</div>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => onRestore(s)}
                  disabled={busy}
                  aria-label={restoreSnapshotLabel(s.createdAt)}
                  className="shrink-0 min-h-[44px] fine-pointer:min-h-0 px-3 py-2 rounded-xl border border-ink/15 bg-white text-sm text-ink/70 hover:bg-ink/4 disabled:opacity-50"
                >
                  Restore
                </button>
              </div>
            ))
          )}
        </div>
      )}

      {status && <p className="mt-2 text-xs text-magenta font-semibold">{status}</p>}
      {error && <p className="mt-2 text-xs text-rose-700">{error}</p>}

      <ConfirmDialog
        open={asking !== null}
        eyebrow={asking?.file}
        title="Restore snapshot"
        body={`${OTHER_IMPORT_WARNING} ${asking?.target.damaged ? `${DAMAGED_RESTORE_ANALYSIS_NOTE} ` : ''}Restore it?`}
        confirmLabel="Restore"
        variant="danger"
        onConfirm={() => {
          const { target: of, file } = asking!;
          setAsking(null);
          void restore(of, file);
        }}
        onClose={() => setAsking(null)}
        takesKeyboard
      />
    </div>
  );
}

/* fe-2 — power-user tuning. Device-local preferences (settings slice,
   localStorage via redux-persist): a rebindable play/pause shortcut,
   accessibility toggles (high-contrast + larger text), and the autosave
   debounce. These apply instantly and per-browser, so — unlike the account
   settings above — there's no Save button; each control dispatches directly. */
const TEXT_SCALE_OPTIONS: { value: TextScale; label: string }[] = [
  { value: 'normal', label: 'Normal' },
  { value: 'large', label: 'Large' },
  { value: 'larger', label: 'Larger' },
];

function AdvancedCard() {
  const dispatch = useAppDispatch();
  const keybindings = useAppSelector((s) => s.settings.keybindings);
  const highContrast = useAppSelector((s) => s.settings.highContrast);
  const textScale = useAppSelector((s) => s.settings.textScale);
  const autosaveDebounceMs = useAppSelector((s) => s.settings.autosaveDebounceMs);
  const autoAdvance = useAppSelector((s) => s.settings.autoAdvance);
  const skipForwardSec = useAppSelector((s) => s.settings.skipForwardSec);
  const skipBackSec = useAppSelector((s) => s.settings.skipBackSec);

  const [capturing, setCapturing] = useState<KeyboardActionId | null>(null);
  /* Local mirror so partial typing (e.g. clearing the field) doesn't clamp
     mid-edit; commit (clamped) on blur / Enter. */
  const [debounceDraft, setDebounceDraft] = useState(String(autosaveDebounceMs));
  useEffect(() => {
    setDebounceDraft(String(autosaveDebounceMs));
  }, [autosaveDebounceMs]);
  /* fe-24 — same draft-then-clamp pattern for the two skip deltas. */
  const [skipForwardDraft, setSkipForwardDraft] = useState(String(skipForwardSec));
  const [skipBackDraft, setSkipBackDraft] = useState(String(skipBackSec));
  useEffect(() => {
    setSkipForwardDraft(String(skipForwardSec));
  }, [skipForwardSec]);
  useEffect(() => {
    setSkipBackDraft(String(skipBackSec));
  }, [skipBackSec]);

  /* Rebind capture — while armed, the next keydown is swallowed and bound.
     Capture phase so it preempts any other global shortcut; Escape cancels;
     unbindable keys (Enter, arrows…) are ignored so capture keeps waiting. */
  useEffect(() => {
    if (!capturing) return;
    const action = capturing;
    function onKey(e: KeyboardEvent) {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Escape') {
        setCapturing(null);
        return;
      }
      const key = normalizeKeyEvent(e);
      if (!key) return;
      dispatch(settingsActions.setKeybinding({ action, key }));
      setCapturing(null);
    }
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [capturing, dispatch]);

  const commitDebounce = () => {
    const n = Number(debounceDraft);
    dispatch(settingsActions.setAutosaveDebounceMs(Number.isFinite(n) ? n : autosaveDebounceMs));
  };
  const commitSkipForward = () => {
    const n = Number(skipForwardDraft);
    dispatch(settingsActions.setSkipForwardSec(Number.isFinite(n) ? n : skipForwardSec));
  };
  const commitSkipBack = () => {
    const n = Number(skipBackDraft);
    dispatch(settingsActions.setSkipBackSec(Number.isFinite(n) ? n : skipBackSec));
  };

  return (
    <SettingsSection
      group={acctGroup(
        'acct-device-local',
        'Device-local (this browser only)',
        'Device-local tuning — applies to this browser only and saves instantly (no Save needed).',
      )}
      overriddenCount={0}
    >
      <div data-testid="account-advanced-card" className="space-y-6">
        {/* Keyboard shortcut — play/pause */}
        <div>
          <span className="block text-sm font-medium text-ink">
            Keyboard shortcut — play / pause
          </span>
          <span className="block text-xs text-ink/60 mt-0.5">
            Toggles the mini-player on the Listen view. Default is Space; rebind to any letter or
            Space.
          </span>
          <div className="mt-2 flex items-center gap-3">
            <kbd
              data-testid="account-play-pause-binding"
              className="px-2.5 py-1 rounded-lg border border-ink/15 bg-ink/4 text-xs font-mono text-ink min-w-12 text-center"
            >
              {formatKeyLabel(keybindings['play-pause'])}
            </kbd>
            <button
              type="button"
              onClick={() => setCapturing('play-pause')}
              data-testid="account-rebind-play-pause"
              aria-pressed={capturing === 'play-pause'}
              className="px-3 py-1.5 min-h-[36px] rounded-full border border-ink/15 bg-white text-xs text-ink hover:bg-ink/4"
            >
              {capturing === 'play-pause' ? 'Press a key… (Esc to cancel)' : 'Rebind'}
            </button>
            <button
              type="button"
              onClick={() => dispatch(settingsActions.resetKeybinding('play-pause'))}
              data-testid="account-reset-play-pause"
              className="px-3 py-1.5 min-h-[36px] rounded-full text-xs text-ink/60 hover:text-ink"
            >
              Reset
            </button>
          </div>
        </div>

        {/* fe-24 — keyboard shortcut — skip back */}
        <div>
          <span className="block text-sm font-medium text-ink">Keyboard shortcut — skip back</span>
          <span className="block text-xs text-ink/60 mt-0.5">
            Rewinds the mini-player by the skip-back delta below. Default is J (mirrors YouTube).
          </span>
          <div className="mt-2 flex items-center gap-3">
            <kbd
              data-testid="account-skip-back-binding"
              className="px-2.5 py-1 rounded-lg border border-ink/15 bg-ink/4 text-xs font-mono text-ink min-w-12 text-center"
            >
              {formatKeyLabel(keybindings['skip-back'])}
            </kbd>
            <button
              type="button"
              onClick={() => setCapturing('skip-back')}
              data-testid="account-rebind-skip-back"
              aria-pressed={capturing === 'skip-back'}
              className="px-3 py-1.5 min-h-[36px] rounded-full border border-ink/15 bg-white text-xs text-ink hover:bg-ink/4"
            >
              {capturing === 'skip-back' ? 'Press a key… (Esc to cancel)' : 'Rebind'}
            </button>
            <button
              type="button"
              onClick={() => dispatch(settingsActions.resetKeybinding('skip-back'))}
              className="px-3 py-1.5 min-h-[36px] rounded-full text-xs text-ink/60 hover:text-ink"
            >
              Reset
            </button>
          </div>
        </div>

        {/* fe-24 — keyboard shortcut — skip forward */}
        <div>
          <span className="block text-sm font-medium text-ink">
            Keyboard shortcut — skip forward
          </span>
          <span className="block text-xs text-ink/60 mt-0.5">
            Fast-forwards the mini-player by the skip-forward delta below. Default is L (mirrors
            YouTube).
          </span>
          <div className="mt-2 flex items-center gap-3">
            <kbd
              data-testid="account-skip-forward-binding"
              className="px-2.5 py-1 rounded-lg border border-ink/15 bg-ink/4 text-xs font-mono text-ink min-w-12 text-center"
            >
              {formatKeyLabel(keybindings['skip-forward'])}
            </kbd>
            <button
              type="button"
              onClick={() => setCapturing('skip-forward')}
              data-testid="account-rebind-skip-forward"
              aria-pressed={capturing === 'skip-forward'}
              className="px-3 py-1.5 min-h-[36px] rounded-full border border-ink/15 bg-white text-xs text-ink hover:bg-ink/4"
            >
              {capturing === 'skip-forward' ? 'Press a key… (Esc to cancel)' : 'Rebind'}
            </button>
            <button
              type="button"
              onClick={() => dispatch(settingsActions.resetKeybinding('skip-forward'))}
              className="px-3 py-1.5 min-h-[36px] rounded-full text-xs text-ink/60 hover:text-ink"
            >
              Reset
            </button>
          </div>
        </div>

        {/* fe-24 — skip deltas (seconds) */}
        <div className="flex flex-wrap gap-x-8 gap-y-4">
          <div>
            <label htmlFor="account-skip-back-sec" className="block text-sm font-medium text-ink">
              Skip-back amount (s)
            </label>
            <span className="block text-xs text-ink/60 mt-0.5">
              {SKIP_SEC_MIN}–{SKIP_SEC_MAX} s.
            </span>
            <input
              id="account-skip-back-sec"
              type="number"
              min={SKIP_SEC_MIN}
              max={SKIP_SEC_MAX}
              step={5}
              value={skipBackDraft}
              onChange={(e) => setSkipBackDraft(e.target.value)}
              onBlur={commitSkipBack}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  commitSkipBack();
                }
              }}
              data-testid="account-skip-back-sec"
              className="mt-2 w-24 rounded-lg border border-ink/15 bg-white px-3 py-2 text-sm tabular-nums text-ink focus:ring-2 focus:ring-magenta/30"
            />
          </div>
          <div>
            <label
              htmlFor="account-skip-forward-sec"
              className="block text-sm font-medium text-ink"
            >
              Skip-forward amount (s)
            </label>
            <span className="block text-xs text-ink/60 mt-0.5">
              {SKIP_SEC_MIN}–{SKIP_SEC_MAX} s.
            </span>
            <input
              id="account-skip-forward-sec"
              type="number"
              min={SKIP_SEC_MIN}
              max={SKIP_SEC_MAX}
              step={5}
              value={skipForwardDraft}
              onChange={(e) => setSkipForwardDraft(e.target.value)}
              onBlur={commitSkipForward}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  commitSkipForward();
                }
              }}
              data-testid="account-skip-forward-sec"
              className="mt-2 w-24 rounded-lg border border-ink/15 bg-white px-3 py-2 text-sm tabular-nums text-ink focus:ring-2 focus:ring-magenta/30"
            />
          </div>
        </div>

        {/* fe-23 — auto-advance to next chapter */}
        <div>
          <span className="block text-sm font-medium text-ink">Auto-advance chapters</span>
          <span className="block text-xs text-ink/60 mt-0.5">
            When a chapter finishes, automatically start the next one (continuous playback). The
            sleep timer's "end of chapter" mode still stops playback.
          </span>
          <Checkbox
            className="mt-2"
            checked={autoAdvance}
            onChange={(value) => dispatch(settingsActions.setAutoAdvance(value))}
            data-testid="account-auto-advance"
            label={
              autoAdvance
                ? 'On — plays continuously through the book.'
                : 'Off — stops at the end of each chapter.'
            }
          />
        </div>

        {/* High-contrast */}
        <div>
          <span className="block text-sm font-medium text-ink">High-contrast theme</span>
          <span className="block text-xs text-ink/60 mt-0.5">
            Maximises text + border contrast for low-vision use. Composes with light or dark.
          </span>
          <Checkbox
            className="mt-2"
            checked={highContrast}
            onChange={(value) => dispatch(settingsActions.setHighContrast(value))}
            data-testid="account-high-contrast"
            label={highContrast ? 'On — high-contrast palette active.' : 'Off — standard palette.'}
          />
        </div>

        {/* Text size */}
        <div>
          <label htmlFor="account-text-scale" className="block text-sm font-medium text-ink">
            Text size
          </label>
          <span className="block text-xs text-ink/60 mt-0.5">
            Scales the whole interface. Larger steps help readability on high-DPI displays.
          </span>
          <select
            id="account-text-scale"
            value={textScale}
            onChange={(e) => dispatch(settingsActions.setTextScale(e.target.value as TextScale))}
            data-testid="account-text-scale"
            className="mt-2 rounded-lg border border-ink/15 bg-white px-3 py-2 text-sm text-ink focus:ring-2 focus:ring-magenta/30"
          >
            {TEXT_SCALE_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </div>

        {/* Autosave debounce */}
        <div>
          <label htmlFor="account-autosave-debounce" className="block text-sm font-medium text-ink">
            Autosave debounce (ms)
          </label>
          <span className="block text-xs text-ink/60 mt-0.5">
            How long edits (cast, manuscript, notes) wait before writing to disk. Higher coalesces
            more; lower saves sooner. {AUTOSAVE_DEBOUNCE_MIN_MS}–{AUTOSAVE_DEBOUNCE_MAX_MS} ms.
          </span>
          <input
            id="account-autosave-debounce"
            type="number"
            min={AUTOSAVE_DEBOUNCE_MIN_MS}
            max={AUTOSAVE_DEBOUNCE_MAX_MS}
            step={100}
            value={debounceDraft}
            onChange={(e) => setDebounceDraft(e.target.value)}
            onBlur={commitDebounce}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                commitDebounce();
              }
            }}
            data-testid="account-autosave-debounce"
            className="mt-2 w-32 rounded-lg border border-ink/15 bg-white px-3 py-2 text-sm tabular-nums text-ink focus:ring-2 focus:ring-magenta/30"
          />
        </div>
      </div>
    </SettingsSection>
  );
}
