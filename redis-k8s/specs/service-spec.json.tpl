{
  "name": "Redis K8s",
  "slug": "redis-k8s",
  "type": "dependency",
  "unique": false,
  "assignable_to": "any",
  "use_default_actions": true,
  "available_actions": ["purge-cache", "restart-instance", "enable-cache-browser"],
  "available_links": ["connect"],
  "selectors": {
    "category": "Database",
    "imported": false,
    "provider": "Kubernetes",
    "sub_category": "Cache"
  },
  "attributes": {
    "schema": {
      "type": "object",
      "$schema": "http://json-schema.org/draft-07/schema#",
      "required": ["size"],
      "uiSchema": {
        "type": "VerticalLayout",
        "elements": [
          {
            "type": "Control",
            "scope": "#/properties/require_auth",
            "options": {
              "showUnfocusedDescription": true
            }
          },
          {
            "type": "Group",
            "label": "Size",
            "elements": [
              {
                "type": "Label",
                "text": "Requests are the same for every size: CPU `50m`, memory `64Mi`. Redis `maxmemory` is ~85% of the memory limit.\n\n| Size | CPU limit | Memory limit | maxmemory |\n|------|-----------|--------------|-----------|\n| XS | 100m | 128Mi | 108mb |\n| S | 200m | 256Mi | 217mb |\n| M | 500m | 512Mi | 435mb |\n| L | 1000m | 1024Mi | 870mb |\n| XL | 2000m | 2048Mi | 1740mb |",
                "options": {
                  "format": "markdown"
                }
              },
              {
                "type": "Control",
                "scope": "#/properties/size",
                "options": {
                  "showUnfocusedDescription": true
                }
              }
            ]
          }
        ]
      },
      "properties": {
        "require_auth": {
          "type": "boolean",
          "title": "Require password",
          "description": "Redis gets a random password, delivered to linked applications as the secret <SERVICE_SLUG>_REDIS_AUTH. Fixed after creation: recreate the service to switch.",
          "default": true,
          "editableOn": ["create"],
          "visibleOn": ["create", "read"]
        },
        "size": {
          "type": "string",
          "title": "Size",
          "description": "Container limits and Redis maxmemory. Can be changed after creation: the instance restarts and the cache is emptied.",
          "enum": ["XS", "S", "M", "L", "XL"],
          "default": "S",
          "editableOn": ["create", "update"],
          "visibleOn": ["create", "read", "update"]
        },
        "redis_image": {
          "type": "string",
          "title": "Redis image",
          "visibleOn": ["read"],
          "editableOn": []
        },
        "cpu_limit": {
          "type": "string",
          "title": "CPU limit",
          "visibleOn": ["read"],
          "editableOn": []
        },
        "memory_limit": {
          "type": "string",
          "title": "Memory limit",
          "visibleOn": ["read"],
          "editableOn": []
        },
        "maxmemory": {
          "type": "string",
          "title": "Redis maxmemory",
          "visibleOn": ["read"],
          "editableOn": []
        },
        "redis_host": {
          "type": "string",
          "title": "Host",
          "description": "In-cluster DNS name of the ClusterIP Service",
          "visibleOn": ["read"],
          "editableOn": []
        },
        "redis_port": {
          "type": "number",
          "title": "Port",
          "visibleOn": ["read"],
          "editableOn": []
        },
        "redis_auth": {
          "type": "string",
          "title": "Password",
          "secret": true,
          "visibleOn": [],
          "editableOn": []
        },
        "explorer_auth": {
          "type": "string",
          "title": "Cache browser password (read)",
          "secret": true,
          "visibleOn": [],
          "editableOn": []
        },
        "explorer_delete_auth": {
          "type": "string",
          "title": "Cache browser password (delete)",
          "secret": true,
          "visibleOn": [],
          "editableOn": []
        },
        "resource_name": {
          "type": "string",
          "title": "Kubernetes resource name",
          "visibleOn": ["read"],
          "editableOn": []
        },
        "resource_namespace": {
          "type": "string",
          "title": "Kubernetes namespace",
          "visibleOn": ["read"],
          "editableOn": []
        }
      }
    },
    "values": {
      "size": "S",
      "require_auth": true
    }
  }
}
