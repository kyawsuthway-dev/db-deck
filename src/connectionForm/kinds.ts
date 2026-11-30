// The connection form's view of the database registry: what each kind offers (fields, defaults, encryption,
// sign-in methods), sent to the form so the webview needs no runtime import. No `vscode`, no I/O.
import { DATABASE_SCOPE, offeredKinds, USES_NETWORK } from '../drivers';
import type { SslMode } from '../types';
import type { KindInfo } from './fields';

/** Encryption settings for a kind that doesn't name its own (DbKind.sslModes). */
export const ALL_SSL_MODES: SslMode[] = ['off', 'require', 'no-verify'];

/** The kinds offered now (hidden ones only in the Extension Development Host), as the form shows them. */
export function kindInfos(): KindInfo[] {
  return offeredKinds().map((k) => ({
    label: k.label,
    type: k.type,
    defaultPort: k.defaultPort,
    defaultUser: k.defaultUser,
    defaultDatabase: k.defaultDatabase,
    logo: k.logo,
    network: USES_NETWORK[k.type],
    database: k.databaseRequired ? 'required' : DATABASE_SCOPE[k.type],
    defaultSsl: k.defaultSsl ?? 'off',
    instances: !!k.instances,
    signIns: k.signIns ?? ['password'],
    readOnlyNote: k.readOnlyNote,
    urlExample: k.urlExample,
    sslModes: k.sslModes ?? ALL_SSL_MODES,
    databaseLabel: k.databaseLabel ?? 'Database',
    sid: !!k.sid,
    privileges: k.privileges ?? [],
    sshLocalPort: !!k.sshLocalPort,
    userOptional: !!k.userOptional,
    mongo: !!k.mongoFields,
    databaseIndex: !!k.databaseIndex,
  }));
}
