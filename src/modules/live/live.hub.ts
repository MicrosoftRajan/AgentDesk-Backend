/* The live hub: remembers which signed-in user owns each open socket and decides who hears
about each change.

Events are a signal only. They carry IDs, never names or phone numbers. The app refetches through
the REST API, so the normal role checks still decide what each person may see.

Callers publish ONLY after their database transaction has committed. publish() never throws: if
delivery fails, the saved change stays saved (the same rule as notifications in AGENTS.md). */
import type { UserRole } from "../../models/enums";

/* What the app receives. Keep these free of personal data. */
export type LiveEvent =
  | { type: "appointment.changed"; appointmentId: string }
  | { type: "slots.changed"; doctorId: string; date: string }
  | { type: "ai_action.changed"; actionId: string }
  /* Plan 39b: the user's own notifications changed (new one, or read). No ID: the app refetches. */
  | { type: "notifications.changed" }
  /* Plan 48b: a visit's saved prescription changed. The ID only: the app refetches. */
  | { type: "prescriptions.changed"; appointmentId: string }
  /* Plan 49b: the patient's own medical records changed (upload or delete). No ID: the app refetches. */
  | { type: "medical_records.changed" }
  /* Plan 54: the patient's own favourite doctors changed. No ID: the app refetches. */
  | { type: "favourites.changed" }
  /* Plan 55b: a change request moved to another state. The ID only: the app refetches. */
  | { type: "change_request.changed"; requestId: string };

/* What the server publishes. The routing fields (profile IDs) decide who receives the event and
are never sent over the wire. */
export type LivePublish =
  | {
      type: "appointment.changed";
      appointmentId: string;
      /* doctors.profile_id of the appointment's doctor, if that doctor has a login. */
      doctorProfileId: string | null;
      /* patients.profile_id of the appointment's patient; null for a walk-in with no login. */
      patientProfileId: string | null;
    }
  | { type: "slots.changed"; doctorId: string; date: string }
  | {
      type: "ai_action.changed";
      actionId: string;
      /* ai_actions.requested_by: the staff member who sent the command. */
      requestedBy: string;
    }
  /* Sent only to this login (profiles.id). */
  | { type: "notifications.changed"; userId: string }
  /* Plan 48b: only the visit's doctor and patient (not the front desk, which never reads prescriptions). */
  | {
      type: "prescriptions.changed";
      appointmentId: string;
      doctorProfileId: string | null;
      patientProfileId: string | null;
    }
  /* Plan 49b: only to that patient's own login (profiles.id). */
  | { type: "medical_records.changed"; patientProfileId: string }
  /* Plan 54: only to that patient's own login (profiles.id). */
  | { type: "favourites.changed"; patientProfileId: string }
  /* Plan 55b: to every admin, the requesting doctor and, once a proposal was sent, the patient. */
  | {
      type: "change_request.changed";
      requestId: string;
      /* doctors.profile_id of the doctor who asked. */
      doctorProfileId: string | null;
      /* patients.profile_id, only when the patient has been shown a proposal; otherwise null. */
      patientProfileId: string | null;
    };

/* The hub only needs to send text, know whether the socket is still open, and close it when the
user's access is revoked (plan 46a). */
export type LiveSocket = {
  send(data: string): void;
  close?(code: number, reason: string): void;
  readonly readyState: number;
};

/* Close code the app treats as "refresh your token, then reconnect". Same value as
CLOSE.invalidToken in live.server.ts (kept here so the hub has no import cycle). */
const CLOSE_REAUTH = 4401;

const OPEN = 1;

/* Front-desk roles see every appointment and every approval card. */
const FRONT_DESK: readonly UserRole[] = ["admin", "receptionist"];

type Client = { userId: string; role: UserRole };

export type LiveHub = {
  /* Registers a socket after its token is verified. Returns false if the user already has the
  maximum number of open sockets. */
  add(socket: LiveSocket, client: Client): boolean;
  remove(socket: LiveSocket): void;
  publish(event: LivePublish): void;
  /* Plan 46a. Closes every open socket of this user with 4401, after their access changed (role
  change, sign-out). The app then refreshes its token: a revoked session is signed out, a changed
  role reconnects with the new role. Never throws. Returns how many sockets it closed. */
  disconnectUser(userId: string): number;
  /* Open sockets for this user (used for the per-user cap). */
  countFor(userId: string): number;
  size(): number;
};

export function createLiveHub(options: { maxSocketsPerUser?: number } = {}): LiveHub {
  const maxPerUser = options.maxSocketsPerUser ?? 5;
  const clients = new Map<LiveSocket, Client>();

  function countFor(userId: string): number {
    let n = 0;
    for (const c of clients.values()) if (c.userId === userId) n++;
    return n;
  }

  function wire(event: LivePublish): LiveEvent {
    switch (event.type) {
      case "appointment.changed":
        return { type: event.type, appointmentId: event.appointmentId };
      case "slots.changed":
        return { type: event.type, doctorId: event.doctorId, date: event.date };
      case "ai_action.changed":
        return { type: event.type, actionId: event.actionId };
      case "notifications.changed":
        return { type: event.type };
      case "prescriptions.changed":
        return { type: event.type, appointmentId: event.appointmentId };
      case "medical_records.changed":
        return { type: event.type };
      case "favourites.changed":
        return { type: event.type };
      case "change_request.changed":
        return { type: event.type, requestId: event.requestId };
    }
  }

  function receives(event: LivePublish, client: Client): boolean {
    switch (event.type) {
      case "slots.changed":
        return true;
      case "appointment.changed":
        return (
          FRONT_DESK.includes(client.role) ||
          (client.role === "doctor" && client.userId === event.doctorProfileId) ||
          (client.role === "patient" && client.userId === event.patientProfileId)
        );
      case "ai_action.changed":
        return FRONT_DESK.includes(client.role) || (client.role !== "patient" && client.userId === event.requestedBy);
      case "notifications.changed":
        return client.userId === event.userId;
      case "prescriptions.changed":
        return (
          (client.role === "doctor" && client.userId === event.doctorProfileId) ||
          (client.role === "patient" && client.userId === event.patientProfileId)
        );
      case "medical_records.changed":
      case "favourites.changed":
        return client.role === "patient" && client.userId === event.patientProfileId;
      case "change_request.changed":
        return (
          client.role === "admin" ||
          (client.role === "doctor" && client.userId === event.doctorProfileId) ||
          (client.role === "patient" && client.userId === event.patientProfileId)
        );
    }
  }

  return {
    add(socket, client) {
      if (countFor(client.userId) >= maxPerUser) return false;
      clients.set(socket, client);
      return true;
    },
    remove(socket) {
      clients.delete(socket);
    },
    publish(event) {
      try {
        const data = JSON.stringify(wire(event));
        for (const [socket, client] of clients) {
          if (socket.readyState !== OPEN || !receives(event, client)) continue;
          try {
            socket.send(data);
          } catch {
            // One broken socket must not stop the others; the heartbeat will drop it.
          }
        }
      } catch {
        // Never let a live update break the request that saved the change.
      }
    },
    disconnectUser(userId) {
      let closed = 0;
      for (const [socket, client] of [...clients]) {
        if (client.userId !== userId) continue;
        // Stop routing to it at once, even before the close handshake finishes.
        clients.delete(socket);
        try {
          socket.close?.(CLOSE_REAUTH, "Sign in again");
          closed++;
        } catch {
          // A socket that cannot close is already gone; the heartbeat cleans up the rest.
        }
      }
      return closed;
    },
    countFor,
    size: () => clients.size,
  };
}
