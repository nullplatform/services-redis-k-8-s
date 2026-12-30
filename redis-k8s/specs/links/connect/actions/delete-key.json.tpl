{
  "name": "Delete key",
  "slug": "delete-key",
  "type": "custom",
  "annotations": {},
  "retryable": false,
  "parallelize": true,
  "parameters": {
    "schema": {
      "type": "object",
      "$schema": "http://json-schema.org/draft-07/schema#",
      "required": [
        "key_ref",
        "key_label",
        "type"
      ],
      "uiSchema": {
        "type": "VerticalLayout",
        "elements": [
          {
            "type": "Control",
            "scope": "#/properties/key_label"
          },
          {
            "type": "Control",
            "scope": "#/properties/type"
          },
          {
            "type": "Control",
            "scope": "#/properties/key_ref"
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
        },
        "type": {
          "type": "string",
          "title": "Type",
          "minLength": 1,
          "maxLength": 64,
          "description": "The key's type when the delete was asked for. The key is not deleted if it holds another type by then."
        },
        "key_ref": {
          "type": "string",
          "title": "Key reference",
          "pattern": "^[A-Za-z0-9_-]{38,2768}$",
          "description": "The key's name, encrypted by the Cache browser's worker, which checks that it is the key shown."
        }
      },
      "additionalProperties": false
    },
    "values": {}
  },
  "results": {
    "schema": {
      "type": "object",
      "required": [],
      "properties": {
        "status": {
          "type": "string",
          "title": "Status",
          "enum": [
            "deleted",
            "already_gone",
            "failed"
          ]
        },
        "message": {
          "type": "string",
          "title": "Message"
        },
        "claim": {
          "type": "string",
          "title": "Claim",
          "description": "The worker run that took the action (a random id): an action runs once."
        },
        "error": {
          "type": "object",
          "title": "Error",
          "description": "Set when the delete failed: the worker's code (the message says what happened).",
          "required": [
            "code"
          ],
          "additionalProperties": false,
          "properties": {
            "code": {
              "type": "string"
            }
          }
        }
      },
      "additionalProperties": false
    },
    "values": {}
  }
}
