import Dexie, { type Table } from 'dexie';
import { createUuid } from './aesGcm';
import { mockPersonas } from './mockKnowledgeGraph';
import { getGraphSnapshot, setStoredGraph } from './storageBridge';
import type { KnowledgeGraph, LearnedField, Persona, ProjectItem } from './types';

export interface StoredVaultDocument {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  category: string;
  createdAt: number;
  updatedAt: number;
  blob: Blob;
}

export interface StoredReceivedFile {
  id: string;
  transferId: string;
  name: string;
  mimeType: string;
  size: number;
  lastModified: number;
  createdAt: number;
  savedToVault: boolean;
  blob: Blob;
}

export class FillItDatabase extends Dexie {
  personas!: Table<Persona, string>;
  projects!: Table<ProjectItem, string>;
  learnedFields!: Table<LearnedField, string>;
  graphMeta!: Table<GraphMeta, string>;
  vaultDocuments!: Table<StoredVaultDocument, string>;
  receivedFiles!: Table<StoredReceivedFile, string>;

  constructor() {
    super('FillItKnowledgeGraph');
    this.version(2).stores({
      personas: 'id',
      projects: 'id',
      learnedFields: 'id, personaId, label',
      graphMeta: 'id',
    });
    this.version(3).stores({
      personas: 'id',
      projects: 'id',
      learnedFields: 'id, personaId, label',
      graphMeta: 'id',
      vaultDocuments: 'id, category, updatedAt',
      receivedFiles: 'id, createdAt, savedToVault',
    });
  }
}

export const db = new FillItDatabase();

interface GraphMeta {
  id: 'root';
  version: number;
  updatedAt: number;
  isUserModified: boolean;
  activePersonaId: string;
}

export function createDefaultGraph(): KnowledgeGraph {
  return {
    version: 1,
    updatedAt: Date.now(),
    isUserModified: false,
    activePersonaId: mockPersonas[0]!.id,
    personas: structuredClone(mockPersonas),
    projects: [
      {
        id: 'project-fillit',
        name: 'FillIt',
        role: 'Lead engineer',
        description: 'A privacy-first browser extension for fast, context-aware form filling.',
        url: '',
        technologies: ['React', 'TypeScript', 'WXT'],
        startDate: '2026-01-01',
        endDate: '',
      },
      {
        id: 'project-accessibility',
        name: 'Accessible Web Platform',
        role: 'Software engineer',
        description: 'Accessible web applications with resilient design systems and progressive enhancement.',
        url: '',
        technologies: ['React', 'Web Components'],
        startDate: '2024-01-01',
        endDate: '2025-12-31',
      },
    ],
    learnedFields: [],
  };
}

export async function readGraph(): Promise<KnowledgeGraph> {
  const [personas, projects, learnedFields, meta, externalGraph] = await Promise.all([
    db.personas.toArray(),
    db.projects.toArray(),
    db.learnedFields.toArray(),
    db.graphMeta.get('root'),
    getGraphSnapshot(),
  ]);
  if (!personas.length) {
    const graph = externalGraph ?? createDefaultGraph();
    await writeLocalDb(graph);
    if (!externalGraph) await setStoredGraph(graph);
    return graph;
  }
  const localGraph: KnowledgeGraph = {
    version: 1,
    updatedAt: meta?.updatedAt ?? 0,
    isUserModified: meta?.isUserModified ?? false,
    activePersonaId: meta?.activePersonaId ?? personas[0]!.id,
    personas,
    projects,
    learnedFields,
  };
  if (externalGraph && externalGraph.updatedAt > localGraph.updatedAt) {
    await writeLocalDb(externalGraph);
    return externalGraph;
  }
  if (!meta) {
    localGraph.updatedAt = externalGraph?.updatedAt ?? Date.now();
    await writeGraph(localGraph);
    return localGraph;
  }
  if (localGraph.updatedAt > (externalGraph?.updatedAt ?? 0)) await setStoredGraph(localGraph);
  return localGraph;
}

async function writeLocalDb(snapshot: KnowledgeGraph): Promise<void> {
  await db.transaction('rw', db.personas, db.projects, db.learnedFields, db.graphMeta, async () => {
    await db.personas.clear();
    await db.projects.clear();
    await db.learnedFields.clear();
    await db.personas.bulkPut(snapshot.personas);
    await db.projects.bulkPut(snapshot.projects);
    await db.learnedFields.bulkPut(snapshot.learnedFields);
    await db.graphMeta.put({
      id: 'root',
      version: snapshot.version,
      updatedAt: snapshot.updatedAt,
      isUserModified: snapshot.isUserModified,
      activePersonaId: snapshot.activePersonaId,
    });
  });
}

export async function writeGraph(graph: KnowledgeGraph): Promise<void> {
  const snapshot: KnowledgeGraph = {
    ...graph,
    updatedAt: graph.updatedAt || Date.now(),
    isUserModified: graph.isUserModified ?? false,
  };
  await writeLocalDb(snapshot);
  await setStoredGraph(snapshot);
}

export async function syncGraph(): Promise<KnowledgeGraph> {
  return readGraph();
}

export async function saveLearnedField(field: Omit<LearnedField, 'id' | 'createdAt' | 'updatedAt'>): Promise<KnowledgeGraph> {
  const graph = await readGraph();
  const now = Date.now();
  const existing = graph.learnedFields.find((item) => item.personaId === field.personaId && item.label.toLowerCase() === field.label.toLowerCase());
  const learned: LearnedField = {
    ...field,
    id: existing?.id ?? createUuid(),
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
  graph.learnedFields = [...graph.learnedFields.filter((item) => item.id !== learned.id), learned];
  graph.updatedAt = now;
  graph.isUserModified = true;
  await writeGraph(graph);
  return graph;
}

export async function resetGraph(): Promise<KnowledgeGraph> {
  const graph = { ...createDefaultGraph(), updatedAt: Date.now(), isUserModified: true };
  await writeGraph(graph);
  return graph;
}
