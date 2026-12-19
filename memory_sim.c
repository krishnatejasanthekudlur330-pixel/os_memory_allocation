#define _CRT_SECURE_NO_WARNINGS
#define WIN32_LEAN_AND_MEAN

#include <winsock2.h>
#include <ws2tcpip.h>
#include <stdio.h>
#include <stdlib.h>
#include <stdarg.h>
#include <string.h>
#include <ctype.h>

#ifdef _MSC_VER
#pragma comment(lib, "ws2_32.lib")
#endif

#define MAX_BLOCKS     32
#define MAX_PROCESSES  32
#define MAX_SEGMENTS   128
#define DEFAULT_PORT   8080
#define REQ_BUF_SIZE   65536
#define RESP_BUF_SIZE  524288

typedef enum {
    ALGO_FIRST_FIT = 0,
    ALGO_BEST_FIT  = 1,
    ALGO_WORST_FIT = 2
} AllocationAlgo;

typedef enum {
    MODE_FIXED   = 0,
    MODE_DYNAMIC = 1
} PartitionMode;

typedef enum {
    INSPECT_OCCUPIED  = 0,
    INSPECT_TOO_SMALL = 1,
    INSPECT_ELIGIBLE  = 2
} InspectStatus;

typedef struct {
    int id;
    int startAddr;
    int size;
    int allocated;
    int processIdx;
    int processSize;
    int internalFrag;
} Segment;

typedef struct {
    int segIdx;
    int blockId;
    int segSize;
    InspectStatus status;
    int leftover;
} Inspection;

typedef struct {
    int processIdx;
    int processSize;
    int chosenSegIdx;
    int chosenBlockId;
    int allocated;
    int scansCount;
    Inspection inspections[MAX_SEGMENTS];
    int inspectionCount;
    Segment afterSegments[MAX_SEGMENTS];
    int afterSegCount;
    int allocatedProcesses;
    int totalAllocatedMem;
    int totalInternalFrag;
    int totalFreeMem;
} SimStep;

typedef struct {
    AllocationAlgo algo;
    PartitionMode mode;
    int blockCount;
    int processCount;
    int totalMemory;
    int totalRequestedMem;
    int allocatedProcesses;
    int totalAllocatedMem;
    int totalInternalFrag;
    int totalFreeMem;
    int externalFrag;
    int totalScans;
    Segment initialSegments[MAX_SEGMENTS];
    int initialSegCount;
    SimStep steps[MAX_PROCESSES];
    int stepCount;
} AlgoResult;

static char g_baseDir[MAX_PATH] = ".";

static const char *algo_key(AllocationAlgo algo) {
    switch (algo) {
        case ALGO_FIRST_FIT: return "first_fit";
        case ALGO_BEST_FIT:  return "best_fit";
        case ALGO_WORST_FIT: return "worst_fit";
        default:             return "unknown";
    }
}

static const char *algo_label(AllocationAlgo algo) {
    switch (algo) {
        case ALGO_FIRST_FIT: return "First Fit";
        case ALGO_BEST_FIT:  return "Best Fit";
        case ALGO_WORST_FIT: return "Worst Fit";
        default:             return "Unknown";
    }
}

static const char *inspect_status_str(InspectStatus st) {
    switch (st) {
        case INSPECT_OCCUPIED:  return "occupied";
        case INSPECT_TOO_SMALL: return "too_small";
        case INSPECT_ELIGIBLE:  return "eligible";
        default:                return "unknown";
    }
}

/* =========================================================================
 * Core OS Contiguous Memory Allocation Algorithms:
 *   a) Worst Fit
 *   b) Best Fit
 *   c) First Fit
 * Supports both Fixed Partitioning and Dynamic Splitting modes.
 * ========================================================================= */
static void simulate_algorithm(
    const int *blocks, int blockCount,
    const int *processes, int processCount,
    AllocationAlgo algo, PartitionMode mode,
    AlgoResult *out
) {
    Segment segs[MAX_SEGMENTS];
    int segCount = 0;
    int addr = 0;
    int i, p;

    memset(out, 0, sizeof(*out));
    out->algo = algo;
    out->mode = mode;
    out->blockCount = blockCount;
    out->processCount = processCount;

    for (i = 0; i < blockCount && i < MAX_BLOCKS; i++) {
        segs[segCount].id = i + 1;
        segs[segCount].startAddr = addr;
        segs[segCount].size = blocks[i];
        segs[segCount].allocated = 0;
        segs[segCount].processIdx = -1;
        segs[segCount].processSize = 0;
        segs[segCount].internalFrag = 0;
        addr += blocks[i];
        out->totalMemory += blocks[i];
        segCount++;
    }

    out->initialSegCount = segCount;
    memcpy(out->initialSegments, segs, sizeof(Segment) * segCount);

    for (p = 0; p < processCount && p < MAX_PROCESSES; p++) {
        out->totalRequestedMem += processes[p];
    }

    for (p = 0; p < processCount && p < MAX_PROCESSES; p++) {
        SimStep *step = &out->steps[out->stepCount++];
        int psize = processes[p];
        int chosen = -1;
        int bestMetric = 0;
        int scans = 0;

        memset(step, 0, sizeof(*step));
        step->processIdx = p;
        step->processSize = psize;
        step->chosenSegIdx = -1;
        step->chosenBlockId = -1;

        for (i = 0; i < segCount; i++) {
            Inspection *ins = &step->inspections[step->inspectionCount++];
            ins->segIdx = i;
            ins->blockId = segs[i].id;
            ins->segSize = segs[i].size;
            scans++;

            if (segs[i].allocated) {
                ins->status = INSPECT_OCCUPIED;
                ins->leftover = 0;
            } else if (segs[i].size < psize) {
                ins->status = INSPECT_TOO_SMALL;
                ins->leftover = segs[i].size - psize;
            } else {
                int waste = segs[i].size - psize;
                ins->status = INSPECT_ELIGIBLE;
                ins->leftover = waste;

                if (algo == ALGO_FIRST_FIT) {
                    chosen = i;
                    break; /* First Fit stops at the first matching hole */
                } else if (algo == ALGO_BEST_FIT) {
                    if (chosen == -1 || waste < bestMetric) {
                        chosen = i;
                        bestMetric = waste;
                    }
                } else if (algo == ALGO_WORST_FIT) {
                    if (chosen == -1 || waste > bestMetric) {
                        chosen = i;
                        bestMetric = waste;
                    }
                }
            }
        }

        step->scansCount = scans;
        out->totalScans += scans;

        if (chosen != -1) {
            step->allocated = 1;
            step->chosenSegIdx = chosen;
            step->chosenBlockId = segs[chosen].id;

            if (mode == MODE_FIXED || segs[chosen].size == psize || segCount >= MAX_SEGMENTS) {
                segs[chosen].allocated = 1;
                segs[chosen].processIdx = p;
                segs[chosen].processSize = psize;
                segs[chosen].internalFrag = segs[chosen].size - psize;
            } else {
                /* Dynamic Splitting: carve exact process size and leave remaining hole */
                int origSize = segs[chosen].size;
                int origAddr = segs[chosen].startAddr;
                int origId   = segs[chosen].id;
                int k;
                for (k = segCount; k > chosen + 1; k--) {
                    segs[k] = segs[k - 1];
                }
                segCount++;

                segs[chosen].id = origId;
                segs[chosen].startAddr = origAddr;
                segs[chosen].size = psize;
                segs[chosen].allocated = 1;
                segs[chosen].processIdx = p;
                segs[chosen].processSize = psize;
                segs[chosen].internalFrag = 0;

                segs[chosen + 1].id = origId;
                segs[chosen + 1].startAddr = origAddr + psize;
                segs[chosen + 1].size = origSize - psize;
                segs[chosen + 1].allocated = 0;
                segs[chosen + 1].processIdx = -1;
                segs[chosen + 1].processSize = 0;
                segs[chosen + 1].internalFrag = 0;
            }
        }

        step->afterSegCount = segCount;
        memcpy(step->afterSegments, segs, sizeof(Segment) * segCount);

        /* Compute running totals after this step */
        for (i = 0; i < segCount; i++) {
            if (segs[i].allocated) {
                step->allocatedProcesses++;
                step->totalAllocatedMem += segs[i].processSize;
                step->totalInternalFrag += segs[i].internalFrag;
            } else {
                step->totalFreeMem += segs[i].size;
            }
        }
    }

    if (out->stepCount > 0) {
        SimStep *last = &out->steps[out->stepCount - 1];
        out->allocatedProcesses = last->allocatedProcesses;
        out->totalAllocatedMem = last->totalAllocatedMem;
        out->totalInternalFrag = last->totalInternalFrag;
        out->totalFreeMem = last->totalFreeMem;
    } else {
        out->totalFreeMem = out->totalMemory;
    }
    /* External fragmentation exists when unallocated processes exist despite free holes */
    out->externalFrag = (out->allocatedProcesses < out->processCount) ? out->totalFreeMem : 0;
}

/* =========================================================================
 * Terminal CLI Output Mode (--cli)
 * ========================================================================= */
static void print_cli_result(const AlgoResult *res, const int *processes) {
    int i, p;
    printf("\n====================================================================\n");
    printf("  %s (%s Partitioning)\n",
           algo_label(res->algo),
           res->mode == MODE_FIXED ? "Fixed" : "Dynamic Splitting");
    printf("====================================================================\n");
    printf("  %-8s %-12s %-12s %-14s %-12s\n",
           "Process", "Size (KB)", "Block ID", "Status", "Waste (KB)");
    printf("  ------------------------------------------------------------------\n");

    for (p = 0; p < res->processCount; p++) {
        const SimStep *st = &res->steps[p];
        if (st->allocated) {
            int waste = 0;
            for (i = 0; i < st->afterSegCount; i++) {
                if (st->afterSegments[i].allocated && st->afterSegments[i].processIdx == p) {
                    waste = st->afterSegments[i].internalFrag;
                    break;
                }
            }
            printf("  P%-7d %-12d Block %-6d %-14s %-12d\n",
                   p + 1, processes[p], st->chosenBlockId, "Allocated", waste);
        } else {
            printf("  P%-7d %-12d %-12s %-14s %-12s\n",
                   p + 1, processes[p], "-", "Not Allocated", "-");
        }
    }

    printf("  ------------------------------------------------------------------\n");
    printf("  Allocated: %d/%d | Used: %d/%d KB (%.1f%%) | Internal Frag: %d KB | Free Holes: %d KB | Scans: %d\n",
           res->allocatedProcesses, res->processCount,
           res->totalAllocatedMem, res->totalMemory,
           res->totalMemory > 0 ? (100.0 * res->totalAllocatedMem / res->totalMemory) : 0.0,
           res->totalInternalFrag, res->totalFreeMem, res->totalScans);
}

static int run_cli_mode(void) {
    int blocks[MAX_BLOCKS], processes[MAX_PROCESSES];
    int nb = 0, np = 0, modeChoice = 0, useDefault = 0, i;

    printf("=============================================================\n");
    printf("  OS Contiguous Memory Allocation Simulator (C CLI Mode)\n");
    printf("  a) Worst Fit   b) Best Fit   c) First Fit\n");
    printf("=============================================================\n\n");
    printf("Use textbook sample input? (1 = Yes, 0 = Enter custom): ");
    if (scanf("%d", &useDefault) != 1) useDefault = 1;

    if (useDefault == 1) {
        int defBlocks[] = {100, 500, 200, 300, 600};
        int defProcs[]  = {212, 417, 112, 426};
        nb = 5;
        np = 4;
        memcpy(blocks, defBlocks, sizeof(defBlocks));
        memcpy(processes, defProcs, sizeof(defProcs));
        modeChoice = 0;
    } else {
        printf("Enter number of memory blocks (1-%d): ", MAX_BLOCKS);
        if (scanf("%d", &nb) != 1 || nb < 1) nb = 1;
        if (nb > MAX_BLOCKS) nb = MAX_BLOCKS;
        for (i = 0; i < nb; i++) {
            printf("  Block %d size (KB): ", i + 1);
            if (scanf("%d", &blocks[i]) != 1 || blocks[i] <= 0) blocks[i] = 100;
        }
        printf("Enter number of processes (1-%d): ", MAX_PROCESSES);
        if (scanf("%d", &np) != 1 || np < 1) np = 1;
        if (np > MAX_PROCESSES) np = MAX_PROCESSES;
        for (i = 0; i < np; i++) {
            printf("  Process P%d size (KB): ", i + 1);
            if (scanf("%d", &processes[i]) != 1 || processes[i] <= 0) processes[i] = 50;
        }
        printf("Partition Mode (0 = Fixed Partitions, 1 = Dynamic Splitting): ");
        if (scanf("%d", &modeChoice) != 1) modeChoice = 0;
    }

    PartitionMode mode = (modeChoice == 1) ? MODE_DYNAMIC : MODE_FIXED;
    AlgoResult resWorst, resBest, resFirst;

    simulate_algorithm(blocks, nb, processes, np, ALGO_WORST_FIT, mode, &resWorst);
    simulate_algorithm(blocks, nb, processes, np, ALGO_BEST_FIT,  mode, &resBest);
    simulate_algorithm(blocks, nb, processes, np, ALGO_FIRST_FIT, mode, &resFirst);

    print_cli_result(&resWorst, processes);
    print_cli_result(&resBest,  processes);
    print_cli_result(&resFirst, processes);
    return 0;
}

/* =========================================================================
 * Minimal JSON Parsing & Serialization Helpers
 * ========================================================================= */
typedef struct {
    char *buf;
    size_t len;
    size_t cap;
} StrBuf;

static void sb_append(StrBuf *sb, const char *fmt, ...) {
    va_list args;
    int needed;
    if (!sb->buf) return;
    va_start(args, fmt);
    needed = vsnprintf(sb->buf + sb->len, sb->cap - sb->len, fmt, args);
    va_end(args);
    if (needed > 0) {
        if (sb->len + (size_t)needed < sb->cap) {
            sb->len += (size_t)needed;
        } else {
            sb->len = sb->cap - 1;
        }
    }
}

static void append_segments_json(StrBuf *sb, const Segment *segs, int count) {
    int i;
    sb_append(sb, "[");
    for (i = 0; i < count; i++) {
        if (i > 0) sb_append(sb, ",");
        sb_append(sb,
            "{\"id\":%d,\"start\":%d,\"size\":%d,\"allocated\":%s,"
            "\"processIdx\":%d,\"processSize\":%d,\"internalFrag\":%d}",
            segs[i].id, segs[i].startAddr, segs[i].size,
            segs[i].allocated ? "true" : "false",
            segs[i].processIdx, segs[i].processSize, segs[i].internalFrag);
    }
    sb_append(sb, "]");
}

static void append_algo_json(StrBuf *sb, const AlgoResult *res) {
    int s, k;
    double util = res->totalMemory > 0
        ? (100.0 * res->totalAllocatedMem / res->totalMemory) : 0.0;

    sb_append(sb, "\"%s\":{", algo_key(res->algo));
    sb_append(sb, "\"name\":\"%s\",", algo_label(res->algo));
    sb_append(sb, "\"mode\":\"%s\",", res->mode == MODE_FIXED ? "fixed" : "dynamic");
    sb_append(sb, "\"totalMemory\":%d,", res->totalMemory);
    sb_append(sb, "\"totalRequestedMem\":%d,", res->totalRequestedMem);
    sb_append(sb, "\"allocatedProcesses\":%d,", res->allocatedProcesses);
    sb_append(sb, "\"processCount\":%d,", res->processCount);
    sb_append(sb, "\"totalAllocatedMem\":%d,", res->totalAllocatedMem);
    sb_append(sb, "\"totalInternalFrag\":%d,", res->totalInternalFrag);
    sb_append(sb, "\"totalFreeMem\":%d,", res->totalFreeMem);
    sb_append(sb, "\"externalFrag\":%d,", res->externalFrag);
    sb_append(sb, "\"utilizationPct\":%.2f,", util);
    sb_append(sb, "\"totalScans\":%d,", res->totalScans);

    sb_append(sb, "\"initialSegments\":");
    append_segments_json(sb, res->initialSegments, res->initialSegCount);

    sb_append(sb, ",\"steps\":[");
    for (s = 0; s < res->stepCount; s++) {
        const SimStep *st = &res->steps[s];
        if (s > 0) sb_append(sb, ",");
        sb_append(sb, "{");
        sb_append(sb, "\"processIdx\":%d,\"processSize\":%d,", st->processIdx, st->processSize);
        sb_append(sb, "\"allocated\":%s,\"chosenSegIdx\":%d,\"chosenBlockId\":%d,",
                  st->allocated ? "true" : "false", st->chosenSegIdx, st->chosenBlockId);
        sb_append(sb, "\"scansCount\":%d,", st->scansCount);
        sb_append(sb, "\"allocatedProcesses\":%d,\"totalAllocatedMem\":%d,",
                  st->allocatedProcesses, st->totalAllocatedMem);
        sb_append(sb, "\"totalInternalFrag\":%d,\"totalFreeMem\":%d,",
                  st->totalInternalFrag, st->totalFreeMem);

        sb_append(sb, "\"inspections\":[");
        for (k = 0; k < st->inspectionCount; k++) {
            const Inspection *ins = &st->inspections[k];
            if (k > 0) sb_append(sb, ",");
            sb_append(sb, "{\"segIdx\":%d,\"blockId\":%d,\"segSize\":%d,\"status\":\"%s\",\"leftover\":%d}",
                      ins->segIdx, ins->blockId, ins->segSize,
                      inspect_status_str(ins->status), ins->leftover);
        }
        sb_append(sb, "],\"afterSegments\":");
        append_segments_json(sb, st->afterSegments, st->afterSegCount);
        sb_append(sb, "}");
    }
    sb_append(sb, "]}");
}

static int parse_int_array(const char *json, const char *key, int *outArr, int maxCount) {
    char pattern[64];
    const char *p;
    int count = 0;

    snprintf(pattern, sizeof(pattern), "\"%s\"", key);
    p = strstr(json, pattern);
    if (!p) return 0;
    p = strchr(p, '[');
    if (!p) return 0;
    p++;

    while (*p && *p != ']' && count < maxCount) {
        while (*p && (isspace((unsigned char)*p) || *p == ',')) p++;
        if (*p == ']' || *p == '\0') break;
        if (isdigit((unsigned char)*p) || (*p == '-' && isdigit((unsigned char)p[1]))) {
            long val = strtol(p, (char **)&p, 10);
            if (val > 0 && val <= 1000000) {
                outArr[count++] = (int)val;
            }
        } else {
            p++;
        }
    }
    return count;
}

static PartitionMode parse_mode(const char *json) {
    const char *p = strstr(json, "\"mode\"");
    if (!p) return MODE_FIXED;
    p = strchr(p, ':');
    if (!p) return MODE_FIXED;
    if (strstr(p, "dynamic") != NULL) {
        const char *q = strstr(p, "dynamic");
        const char *f = strstr(p, "fixed");
        if (!f || q < f) return MODE_DYNAMIC;
    }
    return MODE_FIXED;
}

/* =========================================================================
 * HTTP Server Helpers (Winsock2)
 * ========================================================================= */
static void send_http_response(
    SOCKET client, const char *status, const char *contentType,
    const char *body, size_t bodyLen
) {
    char header[1024];
    int headerLen = snprintf(header, sizeof(header),
        "HTTP/1.1 %s\r\n"
        "Content-Type: %s\r\n"
        "Content-Length: %zu\r\n"
        "Access-Control-Allow-Origin: *\r\n"
        "Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n"
        "Access-Control-Allow-Headers: Content-Type\r\n"
        "Cache-Control: no-store\r\n"
        "Connection: close\r\n\r\n",
        status, contentType, bodyLen);

    send(client, header, headerLen, 0);
    if (body && bodyLen > 0) {
        size_t sent = 0;
        while (sent < bodyLen) {
            int n = send(client, body + sent, (int)(bodyLen - sent), 0);
            if (n <= 0) break;
            sent += (size_t)n;
        }
    }
}

static const char *get_mime_type(const char *filename) {
    const char *ext = strrchr(filename, '.');
    if (!ext) return "application/octet-stream";
    if (strcmp(ext, ".html") == 0) return "text/html; charset=utf-8";
    if (strcmp(ext, ".css")  == 0) return "text/css; charset=utf-8";
    if (strcmp(ext, ".js")   == 0) return "application/javascript; charset=utf-8";
    if (strcmp(ext, ".json") == 0) return "application/json; charset=utf-8";
    if (strcmp(ext, ".svg")  == 0) return "image/svg+xml";
    return "text/plain; charset=utf-8";
}

static void serve_static_file(SOCKET client, const char *filename) {
    char fullPath[MAX_PATH * 2];
    FILE *fp = fopen(filename, "rb");
    long fileSize;
    char *content;

    if (!fp) {
        snprintf(fullPath, sizeof(fullPath), "%s\\%s", g_baseDir, filename);
        fp = fopen(fullPath, "rb");
    }
    if (!fp) {
        const char *msg = "404 Not Found";
        send_http_response(client, "404 Not Found", "text/plain; charset=utf-8", msg, strlen(msg));
        return;
    }

    fseek(fp, 0, SEEK_END);
    fileSize = ftell(fp);
    fseek(fp, 0, SEEK_SET);
    if (fileSize < 0) fileSize = 0;

    content = (char *)malloc((size_t)fileSize + 1);
    if (!content) {
        fclose(fp);
        const char *err = "500 Out of Memory";
        send_http_response(client, "500 Internal Server Error", "text/plain", err, strlen(err));
        return;
    }

    if (fileSize > 0) {
        size_t nread = fread(content, 1, (size_t)fileSize, fp);
        fileSize = (long)nread;
    }
    fclose(fp);

    send_http_response(client, "200 OK", get_mime_type(filename), content, (size_t)fileSize);
    free(content);
}

static void handle_simulate_api(SOCKET client, const char *body) {
    int blocks[MAX_BLOCKS];
    int processes[MAX_PROCESSES];
    int nb = parse_int_array(body, "blocks", blocks, MAX_BLOCKS);
    int np = parse_int_array(body, "processes", processes, MAX_PROCESSES);
    PartitionMode mode = parse_mode(body);

    if (nb <= 0 || np <= 0) {
        const char *err = "{\"error\":\"Please provide at least one positive block size and process size.\"}";
        send_http_response(client, "400 Bad Request", "application/json; charset=utf-8", err, strlen(err));
        return;
    }

    AlgoResult resFirst, resBest, resWorst;
    simulate_algorithm(blocks, nb, processes, np, ALGO_FIRST_FIT, mode, &resFirst);
    simulate_algorithm(blocks, nb, processes, np, ALGO_BEST_FIT,  mode, &resBest);
    simulate_algorithm(blocks, nb, processes, np, ALGO_WORST_FIT, mode, &resWorst);

    printf("[C Engine] Simulated %d blocks x %d processes (%s mode) -> "
           "Worst: %d/%d | Best: %d/%d | First: %d/%d\n",
           nb, np, mode == MODE_FIXED ? "fixed" : "dynamic",
           resWorst.allocatedProcesses, np,
           resBest.allocatedProcesses, np,
           resFirst.allocatedProcesses, np);
    fflush(stdout);

    StrBuf sb;
    sb.buf = (char *)malloc(RESP_BUF_SIZE);
    if (!sb.buf) {
        const char *err = "{\"error\":\"Out of memory\"}";
        send_http_response(client, "500 Internal Server Error", "application/json", err, strlen(err));
        return;
    }
    sb.len = 0;
    sb.cap = RESP_BUF_SIZE;

    sb_append(&sb, "{");
    sb_append(&sb, "\"engine\":\"C (Winsock2)\",");
    sb_append(&sb, "\"mode\":\"%s\",", mode == MODE_FIXED ? "fixed" : "dynamic");
    sb_append(&sb, "\"blocks\":[");
    for (int i = 0; i < nb; i++) {
        if (i > 0) sb_append(&sb, ",");
        sb_append(&sb, "%d", blocks[i]);
    }
    sb_append(&sb, "],\"processes\":[");
    for (int i = 0; i < np; i++) {
        if (i > 0) sb_append(&sb, ",");
        sb_append(&sb, "%d", processes[i]);
    }
    sb_append(&sb, "],\"results\":{");
    append_algo_json(&sb, &resWorst);
    sb_append(&sb, ",");
    append_algo_json(&sb, &resBest);
    sb_append(&sb, ",");
    append_algo_json(&sb, &resFirst);
    sb_append(&sb, "}}");

    send_http_response(client, "200 OK", "application/json; charset=utf-8", sb.buf, sb.len);
    free(sb.buf);
}

static void handle_client(SOCKET client) {
    char *req = (char *)malloc(REQ_BUF_SIZE);
    int total = 0;
    int contentLength = 0;
    char *headerEnd = NULL;

    if (!req) {
        closesocket(client);
        return;
    }

    while (total < REQ_BUF_SIZE - 1) {
        int n = recv(client, req + total, REQ_BUF_SIZE - 1 - total, 0);
        if (n <= 0) break;
        total += n;
        req[total] = '\0';

        if (!headerEnd) {
            headerEnd = strstr(req, "\r\n\r\n");
            if (headerEnd) {
                char *cl = strstr(req, "Content-Length:");
                if (!cl) cl = strstr(req, "content-length:");
                if (cl && cl < headerEnd) {
                    contentLength = atoi(cl + 15);
                }
            }
        }

        if (headerEnd) {
            int bodyOffset = (int)((headerEnd + 4) - req);
            if (total - bodyOffset >= contentLength) break;
        }
    }

    if (total <= 0) {
        free(req);
        closesocket(client);
        return;
    }

    char method[16] = {0};
    char path[256]  = {0};
    sscanf(req, "%15s %255s", method, path);

    char *qmark = strchr(path, '?');
    if (qmark) *qmark = '\0';

    if (strcmp(method, "OPTIONS") == 0) {
        send_http_response(client, "204 No Content", "text/plain", "", 0);
    } else if (strcmp(method, "GET") == 0 && (strcmp(path, "/") == 0 || strcmp(path, "/index.html") == 0)) {
        serve_static_file(client, "index.html");
    } else if (strcmp(method, "GET") == 0 && strcmp(path, "/style.css") == 0) {
        serve_static_file(client, "style.css");
    } else if (strcmp(method, "GET") == 0 && strcmp(path, "/app.js") == 0) {
        serve_static_file(client, "app.js");
    } else if (strcmp(method, "GET") == 0 && strcmp(path, "/api/health") == 0) {
        const char *ok = "{\"status\":\"ok\",\"engine\":\"C (Winsock2)\"}";
        send_http_response(client, "200 OK", "application/json; charset=utf-8", ok, strlen(ok));
    } else if (strcmp(method, "POST") == 0 && strcmp(path, "/api/simulate") == 0) {
        const char *body = headerEnd ? (headerEnd + 4) : "";
        handle_simulate_api(client, body);
    } else {
        const char *nf = "404 Not Found";
        send_http_response(client, "404 Not Found", "text/plain", nf, strlen(nf));
    }

    free(req);
    closesocket(client);
}

static void init_base_dir(const char *argv0) {
    const char *lastSlash = strrchr(argv0, '\\');
    const char *lastFwd   = strrchr(argv0, '/');
    const char *sep = lastSlash > lastFwd ? lastSlash : lastFwd;
    if (sep) {
        size_t len = (size_t)(sep - argv0);
        if (len > 0 && len < sizeof(g_baseDir)) {
            memcpy(g_baseDir, argv0, len);
            g_baseDir[len] = '\0';
        }
    }
}

int main(int argc, char **argv) {
    int port = DEFAULT_PORT;
    int i;

    init_base_dir(argv[0]);

    for (i = 1; i < argc; i++) {
        if (strcmp(argv[i], "--cli") == 0) {
            return run_cli_mode();
        } else if (strcmp(argv[i], "--port") == 0 && i + 1 < argc) {
            port = atoi(argv[++i]);
            if (port <= 0 || port > 65535) port = DEFAULT_PORT;
        }
    }

    WSADATA wsa;
    if (WSAStartup(MAKEWORD(2, 2), &wsa) != 0) {
        fprintf(stderr, "WSAStartup failed.\n");
        return 1;
    }

    SOCKET server = INVALID_SOCKET;
    int boundPort = -1;
    int tryOffset;

    for (tryOffset = 0; tryOffset <= 10; tryOffset++) {
        int candidate = port + tryOffset;
        struct sockaddr_in addr;
        int opt = 1;

        server = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
        if (server == INVALID_SOCKET) continue;

        setsockopt(server, SOL_SOCKET, SO_REUSEADDR, (const char *)&opt, sizeof(opt));

        memset(&addr, 0, sizeof(addr));
        addr.sin_family = AF_INET;
        addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
        addr.sin_port = htons((unsigned short)candidate);

        if (bind(server, (struct sockaddr *)&addr, sizeof(addr)) == 0 &&
            listen(server, 16) == 0) {
            boundPort = candidate;
            break;
        }
        closesocket(server);
        server = INVALID_SOCKET;
    }

    if (server == INVALID_SOCKET || boundPort == -1) {
        fprintf(stderr, "Failed to bind localhost port %d..%d\n", port, port + 10);
        WSACleanup();
        return 1;
    }

    printf("\n");
    printf("==================================================================\n");
    printf("  OS Contiguous Memory Allocation Simulator (C + Winsock2)\n");
    printf("  Algorithms: a) Worst Fit   b) Best Fit   c) First Fit\n");
    printf("==================================================================\n");
    printf("  Localhost Link : http://localhost:%d\n", boundPort);
    printf("  CLI Mode       : memory_sim.exe --cli\n");
    printf("  Press Ctrl+C to stop the server.\n");
    printf("==================================================================\n\n");
    fflush(stdout);

    for (;;) {
        struct sockaddr_in clientAddr;
        int addrLen = sizeof(clientAddr);
        SOCKET client = accept(server, (struct sockaddr *)&clientAddr, &addrLen);
        if (client == INVALID_SOCKET) continue;
        handle_client(client);
    }

    closesocket(server);
    WSACleanup();
    return 0;
}
