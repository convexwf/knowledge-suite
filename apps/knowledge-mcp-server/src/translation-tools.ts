// translation-tools.ts — MCP tools for externally authored reader translations
import {
  deleteKnowledgeTranslation,
  getKnowledgeTranslation,
  getKnowledgeTranslationSource,
  listKnowledgeTranslations,
  saveKnowledgeTranslation,
  type KnowledgeTranslationSectionInput,
  type KnowledgeTranslationTarget,
} from "./ingest-client.js";

type Args = Record<string, unknown>;

const targetProperties = {
  itemId: { type: "string", description: "Knowledge item ID; use this or docId" },
  docId: { type: "string", description: "Parsed document ID; use this or itemId" },
  category: { type: "string", description: "Registered category; defaults to default" },
};

const targetRequirement = {
  anyOf: [{ required: ["itemId"] }, { required: ["docId"] }],
};

const targetLangProperty = {
  type: "string",
  description: "Target language tag, such as zh-CN, zh-TW, ja, or en; defaults to zh-CN",
};

const sourceTool = {
  name: "get_knowledge_translation_source",
  description:
    "Read the source text needed to translate a document, section by section. " +
    "Returns compact serialized Markdown with section IDs, heading paths and source character counts. " +
    "Documents within maxChars are returned complete in one call; larger documents are chunked at section " +
    "boundaries with contextBefore and nextCursor. Use the returned sectionIds when saving translations.",
  inputSchema: {
    type: "object",
    properties: {
      ...targetProperties,
      targetLang: targetLangProperty,
      maxChars: {
        type: "integer",
        minimum: 1000,
        maximum: 200000,
        description: "Maximum source characters per call; defaults to 80000. A single oversized section is returned whole.",
      },
      cursor: {
        type: "integer",
        minimum: 0,
        description: "Section index to resume from; use nextCursor from the previous call.",
      },
      sectionIds: {
        type: "array",
        items: { type: "string" },
        description: "Return only these source section IDs",
      },
      contextChars: {
        type: "integer",
        minimum: 0,
        maximum: 10000,
        description: "Characters of preceding source context to include with a chunk; defaults to 2000",
      },
    },
    ...targetRequirement,
  },
};

export const translationTools = [
  {
    name: "list_knowledge_translations",
    description:
      "List the translation languages already stored for a document or item, with completion counts and update times.",
    inputSchema: {
      type: "object",
      properties: { ...targetProperties },
      ...targetRequirement,
    },
  },
  {
    name: "get_knowledge_translation",
    description:
      "Read stored translations for one target language, including section IDs, source character counts, " +
      "translated blocks, missingSectionIds, and the target language's translation status.",
    inputSchema: {
      type: "object",
      properties: {
        ...targetProperties,
        targetLang: targetLangProperty,
      },
      ...targetRequirement,
    },
  },
  sourceTool,
  {
    name: "save_knowledge_translation",
    description:
      "Persist externally authored translations. Each unit contains one or more contiguous source section " +
      "IDs and translated Markdown; the server parses it into safe blocks and marks it as human-authored. " +
      "Use replace=false to merge/update only the supplied sections, or replace=true to replace the whole " +
      "target language. This tool writes to the Knowledge Store and does not call a model.",
    inputSchema: {
      type: "object",
      properties: {
        ...targetProperties,
        targetLang: targetLangProperty,
        sections: {
          type: "array",
          minItems: 1,
          maxItems: 500,
          items: {
            type: "object",
            properties: {
              sectionIds: {
                type: "array",
                items: { type: "string" },
                minItems: 1,
                description: "One source section ID, or a contiguous range",
              },
              markdown: {
                type: "string",
                description: "Translated Markdown for these sections",
              },
            },
            required: ["sectionIds", "markdown"],
          },
        },
        replace: { type: "boolean", description: "Replace all existing units for this target language" },
        model: { type: "string", description: "Agent or model name recorded on the translation record" },
      },
      required: ["sections"],
      ...targetRequirement,
    },
  },
  {
    name: "delete_knowledge_translation",
    description:
      "Delete a stored translation. Pass sectionIds or partIds to remove selected units, or omit both to delete " +
      "the entire target-language translation for the document.",
    inputSchema: {
      type: "object",
      properties: {
        ...targetProperties,
        targetLang: targetLangProperty,
        sectionIds: { type: "array", items: { type: "string" } },
        partIds: { type: "array", items: { type: "string" } },
      },
      ...targetRequirement,
    },
  },
];

export function isTranslationTool(name: string): boolean {
  return translationTools.some((tool) => tool.name === name);
}

export async function callTranslationTool(name: string, args: Args): Promise<unknown> {
  const target = {
    itemId: typeof args.itemId === "string" ? args.itemId : undefined,
    docId: typeof args.docId === "string" ? args.docId : undefined,
    category: typeof args.category === "string" ? args.category : undefined,
  } satisfies KnowledgeTranslationTarget;
  const targetLang = typeof args.targetLang === "string" ? args.targetLang : undefined;

  switch (name) {
    case "list_knowledge_translations":
      return listKnowledgeTranslations(target);
    case "get_knowledge_translation":
      return getKnowledgeTranslation({ ...target, targetLang });
    case "get_knowledge_translation_source":
      return getKnowledgeTranslationSource({
        ...target,
        targetLang,
        maxChars: typeof args.maxChars === "number" ? args.maxChars : undefined,
        cursor: typeof args.cursor === "number" ? args.cursor : undefined,
        contextChars: typeof args.contextChars === "number" ? args.contextChars : undefined,
        sectionIds: Array.isArray(args.sectionIds)
          ? args.sectionIds.filter((entry): entry is string => typeof entry === "string")
          : undefined,
      });
    case "save_knowledge_translation":
      return saveKnowledgeTranslation({
        ...target,
        targetLang,
        replace: args.replace === true,
        model: typeof args.model === "string" ? args.model : undefined,
        sections: Array.isArray(args.sections)
          ? args.sections as KnowledgeTranslationSectionInput[]
          : [],
      });
    case "delete_knowledge_translation":
      return deleteKnowledgeTranslation({
        ...target,
        targetLang,
        sectionIds: Array.isArray(args.sectionIds)
          ? args.sectionIds.filter((entry): entry is string => typeof entry === "string")
          : undefined,
        partIds: Array.isArray(args.partIds)
          ? args.partIds.filter((entry): entry is string => typeof entry === "string")
          : undefined,
      });
    default:
      throw new Error(`Unknown translation tool: ${name}`);
  }
}
