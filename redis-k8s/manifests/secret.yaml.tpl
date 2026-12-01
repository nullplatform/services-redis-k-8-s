---
apiVersion: v1
kind: Secret
metadata:
  name: ${K8S_NAME}
  namespace: ${K8S_NAMESPACE}
  labels:
    app.kubernetes.io/name: redis-k8s
    app.kubernetes.io/instance: ${K8S_NAME}
    app.kubernetes.io/managed-by: nullplatform
    nullplatform.com/service-id: "${SERVICE_ID}"
type: Opaque
stringData:
  redis-password: "${REDIS_AUTH}"
