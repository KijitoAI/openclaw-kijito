// The plugin's config JSON Schema. Must equal openclaw.plugin.json#configSchema
// (a unit test enforces it); the manifest copy is what OpenClaw reads before load.

export const CONFIG_JSON_SCHEMA = {
  "type": "object",
  "additionalProperties": false,
  "properties": {
    "apiKey": {
      "description": "Kijito API key (kjt_...). A SecretRef or ${KIJITO_API_KEY}; falls back to the KIJITO_API_KEY environment variable.",
      "anyOf": [
        {
          "type": "string"
        },
        {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "source",
            "provider",
            "id"
          ],
          "properties": {
            "source": {
              "type": "string",
              "enum": [
                "env",
                "file",
                "exec",
                "store"
              ]
            },
            "provider": {
              "type": "string"
            },
            "id": {
              "type": "string"
            }
          }
        }
      ]
    },
    "persona": {
      "type": "string",
      "minLength": 1,
      "maxLength": 64,
      "description": "Kijito persona that memories are filed under. Default: the agent's name."
    },
    "baseUrl": {
      "type": "string",
      "description": "Kijito API base URL. Default: https://api.kijito.ai"
    },
    "autoRecall": {
      "type": "boolean",
      "default": true
    },
    "topK": {
      "type": "integer",
      "minimum": 1,
      "maximum": 20,
      "default": 5
    },
    "minScore": {
      "type": "number",
      "minimum": 0,
      "description": "Auto-recall drops results scoring below this. Default 0 (keep all)."
    },
    "maxInjectChars": {
      "type": "integer",
      "minimum": 200,
      "maximum": 8000,
      "default": 1500,
      "description": "Character budget for the memory block added to each turn."
    },
    "recallTimeoutMs": {
      "type": "integer",
      "minimum": 250,
      "maximum": 10000,
      "default": 2500
    },
    "autoCapture": {
      "type": "boolean",
      "default": false
    },
    "startupOnSessionStart": {
      "type": "boolean",
      "default": true
    },
    "startupMaxChars": {
      "type": "integer",
      "minimum": 200,
      "maximum": 8000,
      "default": 1200
    },
    "recallInSharedConversations": {
      "type": "boolean",
      "default": false
    },
    "allowUnknownAudience": {
      "type": "boolean",
      "default": false
    }
  }
} as const;
