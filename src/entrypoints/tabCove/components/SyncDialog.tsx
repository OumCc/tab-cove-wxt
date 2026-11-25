/** 同步面板。页面只负责申请权限、展示后台状态和提交用户确认。 */
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Alert, Anchor, Button, Divider, Group, Loader, Modal, PasswordInput, Radio, Stack, Text, TextInput } from '@mantine/core';
import { browser } from 'wxt/browser';
import { errorMessage, useI18n } from '../../../i18n/index.ts';
import type { MessageKey } from '../../../i18n/messages.ts';
import { hostPermissionPattern, normalizeServerOrigin } from '../../../services/sync/serverAddress.ts';
import { connectSync, disconnectSync, requestSync, resolveDeletion, resolveFirstLink } from '../../../services/syncClient.ts';
import { useSync } from '../../../store/sync.ts';
import type { SyncDeletionDecision, SyncFailure, SyncFirstLinkChoice, SyncStatusView } from '../../../types/sync.ts';
import { downloadLibraryBackup } from './backupFile.ts';

const allowInsecureLocal = import.meta.env.MODE === 'development';
const keyPattern = /^tck_[0-9a-f]{16}_[0-9a-f]{64}$/;
const manualUpdate = 'https://github.com/OumCc/tab-cove-wxt#手动更新';
const firstLinkChoices = {
  merge: 'Merge and keep both',
  'use-remote': 'Replace the local library with the cloud copy',
  'use-local': 'Replace the cloud library with the local copy',
} satisfies Record<SyncFirstLinkChoice['choice'], MessageKey>;
const failureMessages = {
  network: 'Cannot reach the server. Check your network and the server address.',
  'server-error': 'The server could not complete the sync request.',
  'rate-limited': 'The server received too many requests. Wait until the retry time.',
  'retry-exhausted': 'The library kept changing during sync. Try again in a moment.',
  'storage-failed': 'Tab Cove could not read or save sync data on this device.',
  unauthorized: 'This access key is invalid or has been revoked. Ask your administrator for a new key.',
  'account-disabled': 'This sync account is disabled. Contact your administrator.',
  'client-outdated': 'Update Tab Cove to continue syncing.',
  'remote-unsupported': 'Update Tab Cove to read this cloud library.',
  'permission-missing': 'Tab Cove needs permission to access this server.',
  'payload-too-large': 'The library exceeds the server’s size limit for a single version.',
  'remote-invalid': 'The cloud library is invalid. Ask your administrator to check it.',
  'merge-invalid': 'Tab Cove could not produce a valid merged library.',
  'local-unavailable': 'Tab Cove could not read the library on this device.',
  'request-rejected': 'The server rejected the sync request. Contact your administrator if it happens again.',
  'unexpected-response': 'The server returned a response that Tab Cove could not read.',
} satisfies Record<SyncFailure['kind'], MessageKey>;

type Activity = 'connect' | 'sync' | 'authorize' | 'disconnect' | 'backup';
type Confirmation = { connectedAt: string } & (
  | { kind: 'disconnect' }
  | { kind: 'overwrite'; request: SyncFirstLinkChoice }
);

function FailureNotice({ failure, retryAt }: { failure: SyncFailure; retryAt?: string }) {
  const { locale, t } = useI18n();
  const upgrade = failure.kind === 'client-outdated' || failure.kind === 'remote-unsupported';
  return <Alert color={upgrade || failure.kind === 'rate-limited' ? 'orange' : 'red'} role="alert">
    <Stack gap={4} style={{ overflowWrap: 'anywhere' }}>
      <Text size="sm">{t(failureMessages[failure.kind])}</Text>
      {upgrade && <Anchor href={manualUpdate} target="_blank" rel="noreferrer" size="sm">{t('Manual update instructions')}</Anchor>}
      {failure.code && <Text size="sm">{t('Error code: {code}', { code: failure.code })}</Text>}
      {failure.requestId && <Text size="sm">{t('Request ID: {requestId}', { requestId: failure.requestId })}</Text>}
      {retryAt && <Text size="sm">{t('Estimated automatic retry: {time}', {
        time: new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'medium' }).format(new Date(retryAt)),
      })}</Text>}
    </Stack>
  </Alert>;
}

/** 打开同步设置和当前进度；覆盖及断开需要再次确认，覆盖选择绑定展示时的版本。 */
export function SyncDialog({ onClose }: { onClose(): void }) {
  const { locale, t } = useI18n();
  const { status: storedStatus, error: loadError, load } = useSync();
  const [serverAddress, setServerAddress] = useState('');
  const [accessKey, setAccessKey] = useState('');
  const [validationShown, setValidationShown] = useState(false);
  const [choice, setChoice] = useState<SyncFirstLinkChoice>();
  const [confirmation, setConfirmation] = useState<Confirmation>();
  const [activity, setActivity] = useState<Activity>();
  const [operationError, setOperationError] = useState<unknown>();
  const [unsavedStatus, setUnsavedStatus] = useState<{ status: SyncStatusView; read: SyncStatusView | undefined }>();
  const [permissionDenied, setPermissionDenied] = useState(false);
  const [connectFailure, setConnectFailure] = useState<SyncFailure>();
  const [backupDownloaded, setBackupDownloaded] = useState(false);
  const [clock, setClock] = useState(Date.now);
  const operation = useRef<Activity | undefined>(undefined);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const dialogBody = useRef<HTMLDivElement>(null);
  const disconnectButton = useRef<HTMLButtonElement>(null);
  const firstLinkButton = useRef<HTMLButtonElement>(null);
  const restoreConfirmationFocus = useRef<Confirmation['kind'] | undefined>(undefined);

  const status = unsavedStatus && unsavedStatus.read === storedStatus ? unsavedStatus.status : storedStatus;
  const connection = status?.connection;
  const phase = activity === 'sync' && connection ? 'syncing' : status?.phase;
  const firstLink = phase === 'awaiting-first-link' ? status?.firstLink : undefined;
  const deletion = phase === 'awaiting-deletion' || phase === 'paused' ? status?.deletion : undefined;
  const selectedChoice = firstLink && choice?.remoteVersion === firstLink.remoteVersion ? choice.choice : 'merge';
  const confirm = confirmation && connection && confirmation.connectedAt === connection.connectedAt
    && (confirmation.kind === 'disconnect' || confirmation.request.remoteVersion === firstLink?.remoteVersion) ? confirmation : undefined;
  const busy = activity !== undefined;
  const blocking = busy && activity !== 'sync';
  const origin = normalizeServerOrigin(serverAddress, { allowInsecureLocal });
  const key = accessKey.trim();
  const retryAt = status?.failure?.kind === 'rate-limited' && status.retryAt ? Date.parse(status.retryAt) : 0;
  const limited = retryAt > clock;
  const syncNowAvailable = phase === 'idle' || phase === 'error' || phase === 'paused' || phase === 'needs-upgrade' || phase === 'account-disabled';

  useEffect(() => {
    if (!limited) return;
    const delay = Math.min(Math.max(0, retryAt - Date.now()), 2_147_483_647);
    const timer = setTimeout(() => setClock(Date.now()), delay);
    return () => clearTimeout(timer);
  }, [retryAt, limited, clock]);

  useEffect(() => {
    if (confirmation && !confirm) setConfirmation(undefined);
    if (confirm) return;
    const restore = restoreConfirmationFocus.current;
    restoreConfirmationFocus.current = undefined;
    const trigger = restore === 'overwrite' ? firstLinkButton.current : restore === 'disconnect' ? disconnectButton.current : null;
    if (trigger) trigger.focus();
    else if (document.activeElement === document.body) dialogBody.current?.focus();
  }, [confirm, confirmation, phase]);
  useEffect(() => { if (confirm) cancelButton.current?.focus(); }, [confirm]);

  function start(action: Activity) {
    // 后台可以排队断开；其他动作须等当前操作结束。
    if (operation.current && !(operation.current === 'sync' && action === 'disconnect')) return false;
    operation.current = action;
    setActivity(action);
    setOperationError(undefined);
    setPermissionDenied(false);
    setUnsavedStatus(undefined);
    return true;
  }

  function finish(action: Activity) {
    if (operation.current !== action) return;
    operation.current = undefined;
    setActivity(undefined);
  }

  async function refreshAfter(result?: SyncStatusView) {
    await load();
    const read = useSync.getState().status;
    // 设置写入失败时，后台只能在本次响应中返回失败。
    if (result?.failure?.kind === 'storage-failed' && result.connection?.connectedAt === read?.connection?.connectedAt
      && result.lastAttemptAt === read?.lastAttemptAt && read?.failure?.kind !== 'storage-failed') {
      setUnsavedStatus({ status: result, read });
    }
  }

  async function connect(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setValidationShown(true);
    if (!origin || !key || !start('connect')) return;
    setConnectFailure(undefined);
    let granted = false;
    try {
      // 权限申请须直接使用表单提交带来的用户手势。
      granted = await browser.permissions.request({ origins: [hostPermissionPattern(origin)] }).catch(() => false);
      if (!granted) { setPermissionDenied(true); return; }
      const result = await connectSync({ serverOrigin: origin, accessKey: key });
      if (result.connected) {
        setAccessKey(''); setServerAddress(''); setValidationShown(false);
        await refreshAfter(result.status);
      } else {
        setConnectFailure(result.failure);
      }
    } catch (error) {
      setOperationError(error);
      await load();
    } finally {
      finish('connect');
    }
  }

  async function reauthorize() {
    if (!connection || !start('authorize')) return;
    try {
      const granted = await browser.permissions.request({ origins: [hostPermissionPattern(connection.serverOrigin)] }).catch(() => false);
      if (!granted) { setPermissionDenied(true); return; }
      await refreshAfter(await requestSync('manual'));
    } catch (error) {
      setOperationError(error);
      await load();
    } finally {
      finish('authorize');
    }
  }

  async function run(action: 'sync' | 'disconnect', command: () => Promise<SyncStatusView>) {
    if (!start(action)) return;
    setConfirmation(undefined);
    try {
      await refreshAfter(await command());
    } catch (error) {
      setOperationError(error);
      await load();
    } finally {
      finish(action);
    }
  }

  function openConfirmation(next: Confirmation) {
    setBackupDownloaded(false);
    setOperationError(undefined);
    setConfirmation(next);
  }

  function close() {
    if (confirm && !blocking) {
      restoreConfirmationFocus.current = confirm.kind;
      setConfirmation(undefined);
      setOperationError(undefined);
    } else if (!operation.current) onClose();
  }

  async function downloadBackup() {
    if (!start('backup')) return;
    setBackupDownloaded(false);
    try {
      await downloadLibraryBackup();
      setBackupDownloaded(true);
    } catch (error) {
      setOperationError(error);
    } finally {
      finish('backup');
    }
  }

  function chooseDeletion(decision: SyncDeletionDecision['decision']) {
    if (!deletion) return;
    void run('sync', () => resolveDeletion({ decision, remoteVersion: deletion.remoteVersion, localRevision: deletion.localRevision }));
  }

  const overwrite = confirm?.kind === 'overwrite' ? confirm.request : undefined;
  const title = confirm?.kind === 'disconnect' ? t('Disconnect sync?')
    : overwrite ? t(overwrite.choice === 'use-remote' ? 'Replace the local library?' : 'Replace the cloud library?')
    : t('Sync');
  const canClose = confirm ? !blocking : !busy;

  return <Modal opened onClose={close} title={title} closeButtonProps={{ 'aria-label': t(confirm ? 'Cancel' : 'Close'), disabled: !canClose }}
    centered radius="lg" size="lg" closeOnClickOutside={canClose} closeOnEscape={canClose}>
    <Stack ref={dialogBody} tabIndex={-1} gap="md">
      {operationError != null && <Alert color="red" role="alert">{errorMessage(operationError)}</Alert>}
      {loadError && <Alert color="red" role="alert">
        <Text size="sm">{errorMessage(loadError)}</Text>
        <Button mt="xs" size="xs" variant="default" disabled={busy} onClick={() => void load()}>{t('Refresh sync status')}</Button>
      </Alert>}
      {confirm ? <>
        {overwrite ? <>
          <Alert color="orange" role="status">{t(overwrite.choice === 'use-remote'
            ? 'This replaces the library and saving and opening preferences on this device with the cloud copy.'
            : 'This replaces the cloud library with this device’s copy. Other connected devices will receive the change.')}</Alert>
          <Text size="sm">{t('Download a backup of this device before continuing.')}</Text>
          <Button variant="default" loading={activity === 'backup'} disabled={blocking} onClick={() => void downloadBackup()} style={{ alignSelf: 'start' }}>{t('Download backup')}</Button>
          {backupDownloaded && <Text size="sm" role="status">{t('Backup download started.')}</Text>}
        </> : <Text size="sm">{t('Disconnecting keeps your cloud data and the library on this device.')}</Text>}
        <Group justify="flex-end">
          <Button ref={cancelButton} variant="default" disabled={blocking} onClick={close}>{t('Cancel')}</Button>
          {overwrite
            ? <Button color="red" disabled={busy} onClick={() => void run('sync', () => resolveFirstLink(overwrite))}>{t('Confirm replacement')}</Button>
            : <Button color="red" disabled={blocking} onClick={() => void run('disconnect', disconnectSync)}>{t('Disconnect')}</Button>}
        </Group>
      </> : connection ? <>
        <Stack gap="sm">
          <TextInput label={t('Server address')} value={connection.serverOrigin} readOnly />
          <TextInput label={t('Access key display name')} value={connection.accountLabel} readOnly />
          <Text size="sm" c="dimmed">{status?.lastSuccessAt ? t('Last synced {time}', {
            time: new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'medium' }).format(new Date(status.lastSuccessAt)),
          }) : t('No successful sync yet.')}</Text>
        </Stack>
        <Divider />
        {activity === 'disconnect' && <Text size="sm" role="status">{t('Disconnecting…')}</Text>}
        {phase === 'syncing' && <Group gap="xs" role="status"><Loader size="xs" /><Text size="sm">{t('Syncing…')}</Text></Group>}
        {phase === 'idle' && <Text size="sm" role="status">{t('Sync is connected.')}</Text>}
        {status?.failure && phase !== 'syncing' && <FailureNotice failure={status.failure} retryAt={status.retryAt} />}
        {phase === 'needs-upgrade' && !status?.failure && <Alert color="orange" role="alert">
          {t('Update Tab Cove to continue syncing.')}{' '}
          <Anchor href={manualUpdate} target="_blank" rel="noreferrer" size="sm">{t('Manual update instructions')}</Anchor>
        </Alert>}
        {phase === 'credentials-invalid' && <Text size="sm">{t('Disconnect and reconnect with a new access key.')}</Text>}
        {phase === 'needs-reauthorization' && (permissionDenied || !status?.failure) && <Alert color="orange" role="alert">
          {t('Allow access to {origin} to resume sync.', { origin: connection.serverOrigin })}
        </Alert>}
        {firstLink && <>
          <Stack gap={4}>
            <Text size="sm">{t('This device — Spaces: {spaces} · Collections: {collections} · Cards: {tabs}', { ...firstLink.local })}</Text>
            <Text size="sm">{t('Cloud — Spaces: {spaces} · Collections: {collections} · Cards: {tabs}', { ...firstLink.remote })}</Text>
          </Stack>
          <Radio.Group label={t('Choose how to link your libraries')} value={selectedChoice}
            onChange={value => setChoice({ choice: value as SyncFirstLinkChoice['choice'], remoteVersion: firstLink.remoteVersion })}>
            <Stack gap="xs" mt="xs">
              {Object.entries(firstLinkChoices).map(([value, label]) => <Radio key={value} value={value} label={t(label)} disabled={busy} />)}
            </Stack>
          </Radio.Group>
        </>}
        {deletion && <Alert color="orange" title={t(phase === 'paused' ? 'Sync is paused' : 'Confirm large deletion')} role="status">
          <Stack gap={4}>
            <Text size="sm">{t('Cards to delete from this device: {count} of {total}', { ...deletion.inbound })}</Text>
            <Text size="sm">{t('Cards to delete from the cloud: {count} of {total}', { ...deletion.outbound })}</Text>
            {phase === 'paused' && <Text size="sm" mt={4}>{t('Ask your administrator to restore a cloud version, then sync again. You can also disconnect, reconnect, and choose to replace the cloud library with this device.')}</Text>}
          </Stack>
        </Alert>}
        <Group justify="flex-end">
          <Button ref={disconnectButton} variant="default" disabled={blocking} onClick={() => openConfirmation({ kind: 'disconnect', connectedAt: connection.connectedAt })}>{t('Disconnect')}</Button>
          {firstLink && <Button ref={firstLinkButton} disabled={busy} onClick={() => {
            const request = { choice: selectedChoice, remoteVersion: firstLink.remoteVersion };
            if (request.choice === 'merge') void run('sync', () => resolveFirstLink(request));
            else openConfirmation({ kind: 'overwrite', request, connectedAt: connection.connectedAt });
          }}>{t('Continue')}</Button>}
          {phase === 'awaiting-deletion' && deletion && <>
            <Button variant="default" disabled={busy} onClick={() => chooseDeletion('pause')}>{t('Pause sync')}</Button>
            <Button color="red" disabled={busy} onClick={() => chooseDeletion('continue')}>{t('Continue syncing')}</Button>
          </>}
          {phase === 'needs-reauthorization' && <Button loading={activity === 'authorize'} disabled={busy} onClick={() => void reauthorize()}>{t('Authorize again')}</Button>}
          {syncNowAvailable && <Button disabled={busy || limited} onClick={() => void run('sync', () => requestSync('manual'))}>{t('Sync now')}</Button>}
        </Group>
      </> : phase === 'disconnected' ? <form noValidate onSubmit={connect}>
        <Stack gap="md">
          <Text size="sm" c="dimmed">{t('Connect to the Tab Cove server using the address and access key from your administrator.')}</Text>
          <TextInput label={t('Server address')} placeholder={t('https://server-address')} value={serverAddress} required disabled={busy}
            inputMode="url" autoCapitalize="off" autoComplete="off" spellCheck={false} data-autofocus
            onChange={event => setServerAddress(event.currentTarget.value)}
            error={validationShown && !origin ? t(allowInsecureLocal
              ? 'Enter only the host and optional port. Use HTTPS, or HTTP for localhost and 127.0.0.1.'
              : 'Enter an HTTPS address with only a host and optional port.') : undefined} />
          <PasswordInput label={t('Access key')} value={accessKey} required disabled={busy} autoComplete="off" spellCheck={false}
            visibilityToggleButtonProps={{ 'aria-label': t('Show or hide access key') }}
            onChange={event => setAccessKey(event.currentTarget.value)}
            description={key && !keyPattern.test(key) ? t('This key does not match the usual tck_ format. You can still try connecting.') : undefined}
            error={validationShown && !key ? t('Enter your access key.') : undefined} />
          <Stack gap={6}>
            <Text size="sm">{t('Sync includes spaces, collections, cards, their order, group colors, and saving and opening preferences.')}</Text>
            <Text size="sm">{t('Interface preferences and site icons stay on this device.')}</Text>
            <Text size="sm">{t('The server stores titles and URLs as gzip-compressed plaintext. Server administrators can read them, and your data is included in off-site backups.')}</Text>
            <Text size="sm">{t('Avoid saving links with sign-in tokens. Contact your administrator to request deletion of your cloud data. Backup copies expire within 30 days.')}</Text>
          </Stack>
          {permissionDenied && <Alert color="orange" role="alert">{t('Allow access to this server to connect.')}</Alert>}
          {connectFailure && <FailureNotice failure={connectFailure} />}
          {activity === 'connect' && <Text size="sm" role="status">{t('Connecting and checking your access key…')}</Text>}
          <Group justify="flex-end"><Button type="submit" loading={activity === 'connect'} disabled={busy}>{t('Connect')}</Button></Group>
        </Stack>
      </form> : status?.failure ? <>
        <FailureNotice failure={status.failure} retryAt={status.retryAt} />
        <Button variant="default" onClick={() => void load()} style={{ alignSelf: 'start' }}>{t('Refresh sync status')}</Button>
      </> : !loadError && <Text size="sm" role="status">{t('Loading sync status…')}</Text>}
    </Stack>
  </Modal>;
}
