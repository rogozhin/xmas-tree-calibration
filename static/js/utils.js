/* eslint-env browser */
/* global cv */
const OPENCV_URL = 'opencv.js';

function Utils(errorOutputId) {
  const self = this;
  this.errorOutput = document.getElementById(errorOutputId);
  this.loadOpenCv = function (onloadCallback) {
    const script = document.createElement('script');
    script.setAttribute('async', '');
    script.setAttribute('type', 'text/javascript');
    script.addEventListener('load', async () => {
      if (cv.getBuildInformation) {
        console.log(cv.getBuildInformation());
        onloadCallback();
      } else if (cv instanceof Promise) {
        cv = await cv;
        console.log(cv.getBuildInformation());
        onloadCallback();
      } else {
        cv.onRuntimeInitialized = () => {
          console.log(cv.getBuildInformation());
          onloadCallback();
        };
      }
    });
    script.addEventListener('error', () => {
      self.printError(`Failed to load ${OPENCV_URL}`);
    });
    script.src = OPENCV_URL;
    const node = document.getElementsByTagName('script')[0];
    node.parentNode.insertBefore(script, node);
  };
  this.createFileFromUrl = function (path, url, callback) {
    const request = new XMLHttpRequest();
    request.open('GET', url, true);
    request.responseType = 'arraybuffer';
    request.onload = function (ev) {
      if (request.readyState === 4) {
        if (request.status === 200) {
          const data = new Uint8Array(request.response);
          cv.FS_createDataFile('/', path, data, true, false, false);
          callback();
        } else {
          self.printError(`Failed to load ${url} status: ${request.status}`);
        }
      }
    };
    request.send();
  };
  this.loadImageToCanvas = function (url, cavansId) {
    const canvas = document.getElementById(cavansId);
    const ctx = canvas.getContext('2d');
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = function () {
      canvas.width = img.width;
      canvas.height = img.height;
      ctx.drawImage(img, 0, 0, img.width, img.height);
    };
    img.src = url;
  };
  this.executeCode = function (textAreaId) {
    try {
      this.clearError();
      const code = document.getElementById(textAreaId).value;
      eval(code);
    } catch (err) {
      this.printError(err);
    }
  };
  this.clearError = function () {
    this.errorOutput.innerHTML = '';
  };
  this.printError = function (err) {
    if (typeof err === 'undefined') {
      err = '';
    } else if (typeof err === 'number') {
      if (!isNaN(err)) {
        if (typeof cv !== 'undefined') {
          err = `Exception: ${cv.exceptionFromPtr(err).msg}`;
        }
      }
    } else if (typeof err === 'string') {
      const ptr = Number(err.split(' ')[0]);
      if (!isNaN(ptr)) {
        if (typeof cv !== 'undefined') {
          err = `Exception: ${cv.exceptionFromPtr(ptr).msg}`;
        }
      }
    } else if (err instanceof Error) {
      err = err.stack.replace(/\n/g, '<br>');
    }
    this.errorOutput.innerHTML = err;
  };
  this.loadCode = function (scriptId, textAreaId) {
    const scriptNode = document.getElementById(scriptId);
    const textArea = document.getElementById(textAreaId);
    if (scriptNode.type !== 'text/code-snippet') {
      throw Error('Unknown code snippet type');
    }
    textArea.value = scriptNode.text.replace(/^\n/, '');
  };
  this.addFileInputHandler = function (fileInputId, canvasId) {
    const inputElement = document.getElementById(fileInputId);
    inputElement.addEventListener(
      'change',
      (e) => {
        const { files } = e.target;
        if (files.length > 0) {
          const imgUrl = URL.createObjectURL(files[0]);
          self.loadImageToCanvas(imgUrl, canvasId);
        }
      },
      false,
    );
  };
  function onVideoCanPlay() {
    if (self.onCameraStartedCallback) {
      self.onCameraStartedCallback(self.stream, self.video);
    }
  }

  function getDevices() {
    // AFAICT in Safari this only gets default devices until gUM is called :/
    console.log('!!!!!!');
    return navigator.mediaDevices.enumerateDevices();
  }
  function gotDevices(deviceInfos) {
    window.deviceInfos = deviceInfos; // make available to console
    console.log('Available input and output devices:', deviceInfos);
    for (const deviceInfo of deviceInfos) {
      const option = document.createElement('option');
      option.value = deviceInfo.deviceId;
      // if (deviceInfo.kind === 'audioinput') {
      //   option.text = deviceInfo.label || `Microphone ${audioSelect.length + 1}`;
      //   audioSelect.appendChild(option);
      // } else if (deviceInfo.kind === 'videoinput') {
      //   option.text = deviceInfo.label || `Camera ${videoSelect.length + 1}`;
      //   videoSelect.appendChild(option);
      // }
    }
  }

  this.startCamera = function (resolution, callback, videoId) {
    const constraints = {
      qvga: {
        width: {
          exact: 320,
        },
        height: {
          exact: 240,
        },
      },
      vga: {
        width: {
          exact: 640,
        },
        height: {
          exact: 480,
        },
      },
    };
    let video = document.getElementById(videoId);
    if (!video) {
      video = document.createElement('video');
    }
    let videoConstraint = constraints[resolution];
    if (!videoConstraint) {
      videoConstraint = true;
    }
    getDevices().then(gotDevices);
    navigator.mediaDevices
      .getUserMedia({
        video: videoConstraint,
        audio: false,
      })
      .then(function (stream) {
        video.srcObject = stream;
        video.play();
        self.video = video;
        self.stream = stream;
        self.onCameraStartedCallback = callback;
        video.addEventListener('canplay', onVideoCanPlay, false);
      })
      .catch(function (err) {
        self.printError(`Camera Error: ${err.name} ${err.message}`);
      });
  };
  this.stopCamera = function () {
    if (this.video) {
      this.video.pause();
      this.video.srcObject = null;
      this.video.removeEventListener('canplay', onVideoCanPlay);
    }
    if (this.stream) {
      this.stream.getVideoTracks()[0].stop();
    }
  };
}
