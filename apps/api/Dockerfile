FROM python:3.11-slim

WORKDIR /workspace

RUN apt-get update && apt-get install -y \
    ffmpeg \
    imagemagick \
    curl \
    # EXIF-class metadata (packages/transcoder/base.py::parse_exiftool_metadata).
    # Unlike ffprobe it cannot read a presigned URL, so the transcoder now
    # downloads the source into its existing work dir to run this.
    libimage-exiftool-perl \
    && rm -rf /var/lib/apt/lists/*

# Install API dependencies
COPY apps/api/requirements.txt /workspace/apps/api/requirements.txt
RUN pip install --no-cache-dir -r /workspace/apps/api/requirements.txt

# Speaker recognition models (services/diarizer.py), baked in so the running
# container never downloads anything. Fixed files, checked by hash:
#   pyannote segmentation 3.0, MIT (its LICENSE is kept beside it)
#   3D-Speaker CAM++ (VoxCeleb), Apache-2.0
RUN set -eux; \
    base=https://github.com/k2-fsa/sherpa-onnx/releases/download; \
    mkdir -p /opt/speaker-models /tmp/segmentation; \
    curl -fsSL --retry 3 -o /tmp/segmentation.tar.bz2 \
        "$base/speaker-segmentation-models/sherpa-onnx-pyannote-segmentation-3-0.tar.bz2"; \
    curl -fsSL --retry 3 -o /opt/speaker-models/embedding.onnx \
        "$base/speaker-recongition-models/3dspeaker_speech_campplus_sv_en_voxceleb_16k.onnx"; \
    echo "24615ee884c897d9d2ba09bb4d30da6bb1b15e685065962db5b02e76e4996488  /tmp/segmentation.tar.bz2" | sha256sum -c -; \
    echo "98daf9bcf1c8abf3db374fec4c27a5eda7c58705bb3f180d057b085a72a88bb5  /opt/speaker-models/embedding.onnx" | sha256sum -c -; \
    python -c "import tarfile; tarfile.open('/tmp/segmentation.tar.bz2').extractall('/tmp/segmentation', filter='data')"; \
    cp /tmp/segmentation/*/model.onnx /opt/speaker-models/segmentation.onnx; \
    cp /tmp/segmentation/*/LICENSE /opt/speaker-models/LICENSE.segmentation; \
    chmod -R a+rX /opt/speaker-models; \
    rm -rf /tmp/segmentation /tmp/segmentation.tar.bz2

# Copy transcoder package and API
COPY packages/transcoder /workspace/packages/transcoder
COPY apps/api /workspace/apps/api

# Stay in /workspace so imports work as packages
WORKDIR /workspace

CMD ["uvicorn", "apps.api.main:app", "--host", "0.0.0.0", "--port", "8000"]
