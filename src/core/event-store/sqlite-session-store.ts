import type { DatabaseSync } from "node:sqlite";
import type { SessionDescriptor, SessionIndex } from "../projection/types.js";
import type { SessionStore } from "./session-store.js";

/**
 * SQLite-backed SessionStore implementation.
 *
 * Stores session descriptors in the same SQLite database as the event log.
 */
export class SqliteSessionStore implements SessionStore {
	constructor(
		private readonly db: DatabaseSync,
		private readonly workspaceId: string,
	) {
		this._initSchema();
	}

	getSessionIndex(): SessionIndex | undefined {
		const sessions = this._loadSessions();
		if (sessions.length === 0) {
			return undefined;
		}
		const meta = this._loadIndexMeta();
		return {
			sessions,
			watermark_sequence: meta?.watermark_sequence,
			active_session_id: meta?.active_session_id ?? undefined,
		};
	}

	/** Drop all session rows and the watermark (used to rebuild a disposable projection). */
	clearSessionIndex(): void {
		this.db.exec("begin");
		try {
			this.db.exec("delete from sessions; delete from session_index_meta;");
			this.db.exec("commit");
		} catch (error) {
			this.db.exec("rollback");
			throw error;
		}
	}

	saveSessionIndex(index: SessionIndex): void {
		this.db.exec("begin");
		try {
			this._saveSessionIndexInTx(index);
			this.db.exec("commit");
		} catch (error) {
			this.db.exec("rollback");
			throw error;
		}
	}

	private _saveSessionIndexInTx(index: SessionIndex): void {
		const upsertSession = this.db.prepare(`
			insert into sessions (
				session_id, workspace_id, name, created_by, status,
				parent_session_id, fork_at_event_id, summary_event_id,
				boundary_reason, source_ref_json, created_at
			) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			on conflict(session_id) do update set
				name = excluded.name,
				status = excluded.status,
				parent_session_id = excluded.parent_session_id,
				fork_at_event_id = excluded.fork_at_event_id,
				summary_event_id = excluded.summary_event_id,
				boundary_reason = excluded.boundary_reason,
				source_ref_json = excluded.source_ref_json
		`);
		for (const session of index.sessions) {
			upsertSession.run(
				session.session_id,
				session.workspace_id,
				session.name ?? null,
				session.created_by,
				session.status,
				session.parent_session_id ?? null,
				session.fork_at_event_id ?? null,
				session.summary_event_id ?? null,
				session.boundary_reason ?? null,
				session.source_ref ? JSON.stringify(session.source_ref) : null,
				session.created_at,
			);
		}

		// Watermark: only move forward so a stale concurrent writer never rewinds
		// the replay cursor past events a newer writer already persisted.
		if (index.watermark_sequence !== undefined) {
			this.db
				.prepare(`
					insert into session_index_meta (workspace_id, watermark_sequence, active_session_id)
					values (?, ?, ?)
					on conflict(workspace_id) do update set
						watermark_sequence = max(session_index_meta.watermark_sequence, excluded.watermark_sequence),
						active_session_id = coalesce(excluded.active_session_id, session_index_meta.active_session_id)
				`)
				.run(
					this.workspaceId,
					index.watermark_sequence,
					index.active_session_id ?? null,
				);
		}
	}

	private _initSchema(): void {
		const existingCols = this.db.prepare("pragma table_info(sessions)").all() as Array<{ name: string }>;
		if (existingCols.some((col) => col.name === "thread_id" || col.name === "start_event_id")) {
			// Legacy range/thread schema has NOT NULL thread_id/start_event_id/end_event_id columns;
			// recreate cleanly so existing local DBs never fail on upsert.
			this.db.exec("drop table if exists threads; drop table if exists sessions; drop table if exists session_index_meta;");
		}
		this.db.exec(`
			create table if not exists sessions (
				session_id text primary key,
				workspace_id text not null,
				name text,
				created_by text not null,
				status text not null default 'active',
				parent_session_id text,
				fork_at_event_id text,
				summary_event_id text,
				boundary_reason text,
				source_ref_json text,
				created_at integer not null
			);

			create index if not exists idx_sessions_workspace_id on sessions(workspace_id);
			create index if not exists idx_sessions_parent_id on sessions(parent_session_id);

			create table if not exists session_index_meta (
				workspace_id text primary key,
				watermark_sequence integer not null,
				active_session_id text
			);
		`);
		this._ensureColumn("sessions", "status", "text not null default 'active'");
		this._ensureColumn("sessions", "fork_at_event_id", "text");
		this._ensureColumn("sessions", "source_ref_json", "text");
		this._ensureColumn("session_index_meta", "active_session_id", "text");
	}

	private _ensureColumn(table: string, column: string, definition: string): void {
		const rows = this.db.prepare(`pragma table_info(${table})`).all() as Array<{ name: string }>;
		if (rows.some((row) => row.name === column)) return;
		this.db.exec(`alter table ${table} add column ${column} ${definition}`);
	}

	private _loadIndexMeta(): { watermark_sequence?: number; active_session_id?: string | null } | undefined {
		const row = this.db
			.prepare("select watermark_sequence, active_session_id from session_index_meta where workspace_id = ?")
			.get(this.workspaceId) as
			| { watermark_sequence: number; active_session_id?: string | null }
			| undefined;
		return row;
	}

	private _loadSessions(): SessionDescriptor[] {
		const rows = this.db.prepare("select * from sessions").all() as SessionRow[];
		return rows.map((row) => ({
			session_id: row.session_id,
			workspace_id: row.workspace_id,
			name: row.name ?? undefined,
			created_by: row.created_by as SessionDescriptor["created_by"],
			status: (row.status as SessionDescriptor["status"]) || "active",
			parent_session_id: row.parent_session_id ?? undefined,
			fork_at_event_id: row.fork_at_event_id ?? undefined,
			summary_event_id: row.summary_event_id ?? undefined,
			boundary_reason: row.boundary_reason as SessionDescriptor["boundary_reason"] | undefined,
			source_ref: row.source_ref_json ? safeParseSourceRef(row.source_ref_json) : undefined,
			created_at: row.created_at,
		}));
	}
}

function safeParseSourceRef(json: string): SessionDescriptor["source_ref"] {
	try {
		return JSON.parse(json) as SessionDescriptor["source_ref"];
	} catch {
		return undefined;
	}
}

type SessionRow = {
	session_id: string;
	workspace_id: string;
	name: string | null;
	created_by: string;
	status: string | null;
	parent_session_id: string | null;
	fork_at_event_id: string | null;
	summary_event_id: string | null;
	boundary_reason: string | null;
	source_ref_json: string | null;
	created_at: number;
};
