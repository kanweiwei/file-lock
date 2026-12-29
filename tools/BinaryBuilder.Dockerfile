ARG NODE_VERSION=20
ARG VARIANT=bookworm

FROM node:$NODE_VERSION-$VARIANT

ARG VARIANT

RUN if [ "$VARIANT" = "alpine" ] ; then apk add build-base python3 --update-cache ; fi

WORKDIR /usr/src/build

COPY . .
RUN npm install --ignore-scripts

RUN npx node-gyp configure
RUN npx node-gyp build

RUN node --test test/index.test.js

# Same layout prebuildify --napi --tag-libc produces (see node-gyp-build):
# prebuilds/<platform>-<arch>/<encoded-package-name>.<libc>.node
RUN PLATFORM_ARCH=$(node -p "process.platform + '-' + process.arch") \
    && LIBC=$(node -p "process.report.getReport().header.glibcVersionRuntime ? 'glibc' : 'musl'") \
    && mkdir -p "prebuilds/$PLATFORM_ARCH" \
    && cp build/Release/file_lock.node "prebuilds/$PLATFORM_ARCH/@camol+file-lock.$LIBC.node" \
    && ls -l "prebuilds/$PLATFORM_ARCH"

RUN (ldd build/Release/file_lock.node || true)

CMD ["sh"]
