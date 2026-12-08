/** Local mirror of A2UI v0.9 envelope shapes (avoids importing from core into the browser bundle). */

export interface A2uiComponent {
  id: string;
  component: string;
  children?: string[] | { path: string; componentId: string };
  child?: string;
  [key: string]: unknown;
}

export interface CreateSurfaceMessage {
  version: 'v0.9';
  createSurface: {
    surfaceId: string;
    catalogId: string;
    theme?: Record<string, unknown>;
    sendDataModel?: boolean;
  };
}

export interface UpdateComponentsMessage {
  version: 'v0.9';
  updateComponents: {
    surfaceId: string;
    components: A2uiComponent[];
  };
}

export interface UpdateDataModelMessage {
  version: 'v0.9';
  updateDataModel: {
    surfaceId: string;
    path?: string;
    value?: unknown;
  };
}

export interface DeleteSurfaceMessage {
  version: 'v0.9';
  deleteSurface: {
    surfaceId: string;
  };
}

export type A2uiMessage =
  | CreateSurfaceMessage
  | UpdateComponentsMessage
  | UpdateDataModelMessage
  | DeleteSurfaceMessage;

export interface SurfaceState {
  surfaceId: string;
  catalogId: string;
  components: Map<string, A2uiComponent>;
  dataModel: Record<string, unknown>;
  theme?: Record<string, unknown>;
  sendDataModel: boolean;
  /** Monotonic revision incremented on server createSurface / updateDataModel / action frames. */
  dataRevision: number;
  /** Monotonic revision incremented only by assistant updateDataModel frames (not user action bumps). */
  assistantRevision?: number;
  /** Lifecycle generation incremented when the same surfaceId is recreated. */
  generation?: number;
  /** Set when the latest envelope deleted this surface. */
  deleted?: boolean;
}

export interface ActionPayload {
  surfaceId: string;
  name: string;
  label?: string;
  generation?: number;
  baseDataRevision?: number;
  context: Record<string, unknown>;
  formState?: Record<string, unknown>;
  dataModel?: Record<string, unknown>;
}

export interface SurfaceDraftPayload {
  surfaceId: string;
  dataRevision: number;
  generation?: number;
  dataModel: Record<string, unknown>;
}
