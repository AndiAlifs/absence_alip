# Stage 1: Build Go binary
FROM golang:1.24-alpine AS builder

WORKDIR /src

RUN apk add --no-cache git ca-certificates

COPY go.mod go.sum ./
RUN go mod download

COPY . .

RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/attendance-server .

# Stage 2: Minimal runtime image
FROM alpine:3.21

RUN apk add --no-cache ca-certificates tzdata \
    && addgroup -g 10001 -S app \
    && adduser -u 10001 -S app -G app

COPY --from=builder /out/attendance-server /usr/local/bin/attendance-server

USER 10001:10001

ENV GIN_MODE=release \
    PORT=8080 \
    TZ=Asia/Makassar

EXPOSE 8080

ENTRYPOINT ["/usr/local/bin/attendance-server"]
