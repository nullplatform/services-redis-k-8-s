---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: ${K8S_NAME}
  namespace: ${K8S_NAMESPACE}
  labels:
    app.kubernetes.io/name: redis-k8s
    app.kubernetes.io/instance: ${K8S_NAME}
    app.kubernetes.io/managed-by: nullplatform
    nullplatform.com/service-id: "${SERVICE_ID}"
spec:
  replicas: 1
  # A cache without persistence: replace the pod instead of running two at once.
  strategy:
    type: Recreate
  selector:
    matchLabels:
      app.kubernetes.io/name: redis-k8s
      app.kubernetes.io/instance: ${K8S_NAME}
  template:
    metadata:
      labels:
        app.kubernetes.io/name: redis-k8s
        app.kubernetes.io/instance: ${K8S_NAME}
        app.kubernetes.io/managed-by: nullplatform
        nullplatform.com/service-id: "${SERVICE_ID}"
    spec:
      automountServiceAccountToken: false
      securityContext:
        # uid/gid of the redis user in the official image.
        runAsNonRoot: true
        runAsUser: 999
        runAsGroup: 999
        fsGroup: 999
        seccompProfile:
          type: RuntimeDefault
      containers:
        - name: redis
          image: ${REDIS_IMAGE}
          imagePullPolicy: IfNotPresent
${REDIS_AUTH_ENV}          command: ["sh", "-c"]
          args:
            - >-
              exec redis-server${REDIS_AUTH_ARGS}${REDIS_USER_ARGS}
              --maxmemory "${MAXMEMORY}"
              --maxmemory-policy "${MAXMEMORY_POLICY}"
              --save ""
              --appendonly no
              --port ${REDIS_PORT}
          ports:
            - name: redis
              containerPort: ${REDIS_PORT}
              protocol: TCP
          resources:
            requests:
              cpu: "${CPU_REQUEST}"
              memory: "${MEMORY_REQUEST}"
            limits:
              cpu: "${CPU_LIMIT}"
              memory: "${MEMORY_LIMIT}"
          securityContext:
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            capabilities:
              drop: ["ALL"]
          readinessProbe:
            tcpSocket:
              port: redis
            initialDelaySeconds: 5
            periodSeconds: 10
          livenessProbe:
            tcpSocket:
              port: redis
            initialDelaySeconds: 15
            periodSeconds: 20
          volumeMounts:
            # Redis' working directory; nothing is persisted (--save "", no AOF).
            - name: data
              mountPath: /data
      volumes:
        - name: data
          emptyDir: {}
---
apiVersion: v1
kind: Service
metadata:
  name: ${K8S_NAME}
  namespace: ${K8S_NAMESPACE}
  labels:
    app.kubernetes.io/name: redis-k8s
    app.kubernetes.io/instance: ${K8S_NAME}
    app.kubernetes.io/managed-by: nullplatform
    nullplatform.com/service-id: "${SERVICE_ID}"
spec:
  type: ClusterIP
  selector:
    app.kubernetes.io/name: redis-k8s
    app.kubernetes.io/instance: ${K8S_NAME}
  ports:
    - name: redis
      port: ${REDIS_PORT}
      targetPort: redis
      protocol: TCP
