{
  "name": "Reveal key",
  "slug": "reveal-key",
  "type": "custom",
  "annotations": {
    "execution": "sync",
    "persist_result": false,
    "timeout_ms": 20000
  },
  "retryable": false,
  "parallelize": true,
  "parameters": {
    "schema": {
      "type": "object",
      "$schema": "http://json-schema.org/draft-07/schema#",
      "required": [
        "key_label"
      ],
      "uiSchema": {
        "type": "VerticalLayout",
        "elements": [
          {
            "type": "Control",
            "scope": "#/properties/key_label"
          }
        ]
      },
      "properties": {
        "key_label": {
          "type": "string",
          "title": "Key",
          "minLength": 1,
          "maxLength": 8256,
          "description": "The key's name as the Cache browser shows it. A part that may be a credential or personal data is masked, and the name then ends in a mark of its own (#3f9a1c7e) that no other key shows: to compare it, search for the whole name in the Cache browser with this same link."
        }
      },
      "additionalProperties": false
    },
    "values": {}
  },
  "results": {
    "schema": {
      "type": "object",
      "required": [
        "sealed"
      ],
      "additionalProperties": false,
      "properties": {
        "sealed": {
          "type": "object",
          "title": "Sealed result",
          "description": "The result (or the error, with its details) encrypted to the reply_key of the browser tab that asked: X25519 + HKDF-SHA256 + AES-256-GCM, v1. Only that tab can open it.",
          "required": [
            "v",
            "epk",
            "iv",
            "ct"
          ],
          "additionalProperties": false,
          "properties": {
            "v": {
              "type": "integer",
              "const": 1
            },
            "epk": {
              "type": "string",
              "pattern": "^[A-Za-z0-9_-]{43}$"
            },
            "iv": {
              "type": "string",
              "pattern": "^[A-Za-z0-9_-]{16}$"
            },
            "ct": {
              "type": "string",
              "pattern": "^[A-Za-z0-9_-]+$"
            }
          }
        }
      }
    },
    "values": {}
  }
}
