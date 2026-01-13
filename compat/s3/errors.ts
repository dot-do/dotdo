/**
 * @dotdo/s3/errors - S3 Error Classes
 *
 * AWS SDK v3 compatible error classes for S3 operations.
 * Enhanced with CompatError properties for unified cross-SDK error handling.
 *
 * @example
 * ```typescript
 * import { NoSuchBucket, NoSuchKey, S3ServiceException } from '@dotdo/s3'
 *
 * try {
 *   await client.send(new GetObjectCommand({ Bucket: 'missing', Key: 'file.txt' }))
 * } catch (error) {
 *   if (error instanceof NoSuchBucket) {
 *     console.log('Bucket does not exist')
 *   } else if (error instanceof NoSuchKey) {
 *     console.log('Object does not exist')
 *   }
 * }
 * ```
 *
 * @example Unified error handling
 * ```typescript
 * import { isCompatError } from '@dotdo/compat/core'
 *
 * try {
 *   await client.send(new GetObjectCommand({ Bucket: 'my-bucket', Key: 'key' }))
 * } catch (error) {
 *   if (isCompatError(error)) {
 *     console.log(error.sdk)       // 's3'
 *     console.log(error.retryable) // true for server errors
 *   }
 * }
 * ```
 */

import type { ResponseMetadata } from './types'
import { fromAWSError, type CompatError } from '../core/errors'

// =============================================================================
// Error Options
// =============================================================================

interface S3ErrorOptions {
  message?: string
  $metadata?: ResponseMetadata
}

// =============================================================================
// Base Exception
// =============================================================================

/**
 * Base exception class for all S3 service errors
 *
 * Enhanced with CompatError properties for unified cross-SDK error handling.
 * Preserves AWS SDK v3 compatible properties ($fault, $metadata).
 */
export class S3ServiceException extends Error {
  readonly $fault: 'client' | 'server' = 'client'
  readonly $metadata: ResponseMetadata
  override readonly name: string = 'S3ServiceException'

  // CompatError-compatible properties for unified error handling
  /** SDK identifier for cross-SDK error handling */
  readonly sdk: string = 's3'
  /** Normalized error code (SCREAMING_SNAKE_CASE) */
  readonly compatCode: string
  /** HTTP status code (alias for $metadata.httpStatusCode) */
  readonly statusCode: number
  /** Whether this error is safe to retry */
  readonly retryable: boolean
  /** Request ID for debugging */
  readonly requestId?: string

  constructor(options: S3ErrorOptions = {}) {
    super(options.message || 'An S3 error occurred')
    this.name = 'S3ServiceException'
    this.$metadata = options.$metadata || { httpStatusCode: 500 }
    this.statusCode = this.$metadata.httpStatusCode ?? 500
    this.requestId = this.$metadata.requestId

    // Compute compat properties using fromAWSError
    const awsErrorShape = {
      name: this.name,
      message: this.message,
      $fault: this.$fault,
      $metadata: {
        httpStatusCode: this.statusCode,
        requestId: this.requestId,
        extendedRequestId: this.$metadata.extendedRequestId,
      },
    }
    const compatError = fromAWSError(awsErrorShape, 's3')
    this.compatCode = compatError.code
    this.retryable = compatError.retryable
  }

  /**
   * Convert to a normalized CompatError instance
   */
  toCompatError(): CompatError {
    return fromAWSError(
      {
        name: this.name,
        message: this.message,
        $fault: this.$fault,
        $metadata: {
          httpStatusCode: this.statusCode,
          requestId: this.requestId,
          extendedRequestId: this.$metadata.extendedRequestId,
        },
      },
      's3'
    )
  }

  /**
   * Serialize to JSON with both AWS and compat properties
   */
  toJSON(): Record<string, unknown> {
    return {
      name: this.name,
      message: this.message,
      $fault: this.$fault,
      $metadata: this.$metadata,
      // Compat properties
      sdk: this.sdk,
      compatCode: this.compatCode,
      statusCode: this.statusCode,
      retryable: this.retryable,
      requestId: this.requestId,
    }
  }
}

// =============================================================================
// Bucket Errors
// =============================================================================

/**
 * The specified bucket does not exist
 */
export class NoSuchBucket extends S3ServiceException {
  override readonly name = 'NoSuchBucket'

  constructor(options: S3ErrorOptions = {}) {
    super({
      message: 'The specified bucket does not exist',
      $metadata: { httpStatusCode: 404 },
      ...options,
    })
    this.name = 'NoSuchBucket'
  }
}

/**
 * The requested bucket name is not available
 */
export class BucketAlreadyExists extends S3ServiceException {
  override readonly name = 'BucketAlreadyExists'

  constructor(options: S3ErrorOptions = {}) {
    super({
      message: 'The requested bucket name is not available',
      $metadata: { httpStatusCode: 409 },
      ...options,
    })
    this.name = 'BucketAlreadyExists'
  }
}

/**
 * A bucket already exists and is owned by you
 */
export class BucketAlreadyOwnedByYou extends S3ServiceException {
  override readonly name = 'BucketAlreadyOwnedByYou'

  constructor(options: S3ErrorOptions = {}) {
    super({
      message: 'A bucket with this name already exists and is owned by you',
      $metadata: { httpStatusCode: 409 },
      ...options,
    })
    this.name = 'BucketAlreadyOwnedByYou'
  }
}

/**
 * The bucket you tried to delete is not empty
 */
export class BucketNotEmpty extends S3ServiceException {
  override readonly name = 'BucketNotEmpty'

  constructor(options: S3ErrorOptions = {}) {
    super({
      message: 'The bucket you tried to delete is not empty',
      $metadata: { httpStatusCode: 409 },
      ...options,
    })
    this.name = 'BucketNotEmpty'
  }
}

// =============================================================================
// Object Errors
// =============================================================================

/**
 * The specified key does not exist
 */
export class NoSuchKey extends S3ServiceException {
  override readonly name = 'NoSuchKey'

  constructor(options: S3ErrorOptions = {}) {
    super({
      message: 'The specified key does not exist',
      $metadata: { httpStatusCode: 404 },
      ...options,
    })
    this.name = 'NoSuchKey'
  }
}

/**
 * Object is being restored
 */
export class ObjectNotInActiveTierError extends S3ServiceException {
  override readonly name = 'ObjectNotInActiveTierError'

  constructor(options: S3ErrorOptions = {}) {
    super({
      message: 'The source object of the COPY operation is not in the active tier',
      $metadata: { httpStatusCode: 403 },
      ...options,
    })
    this.name = 'ObjectNotInActiveTierError'
  }
}

/**
 * The specified object already exists (for conditional puts)
 */
export class ObjectAlreadyInActiveTierError extends S3ServiceException {
  override readonly name = 'ObjectAlreadyInActiveTierError'

  constructor(options: S3ErrorOptions = {}) {
    super({
      message: 'The restore request was accepted, and the object is being restored',
      $metadata: { httpStatusCode: 200 },
      ...options,
    })
    this.name = 'ObjectAlreadyInActiveTierError'
  }
}

// =============================================================================
// Multipart Upload Errors
// =============================================================================

/**
 * The specified multipart upload does not exist
 */
export class NoSuchUpload extends S3ServiceException {
  override readonly name = 'NoSuchUpload'

  constructor(options: S3ErrorOptions = {}) {
    super({
      message: 'The specified multipart upload does not exist',
      $metadata: { httpStatusCode: 404 },
      ...options,
    })
    this.name = 'NoSuchUpload'
  }
}

/**
 * One or more of the specified parts could not be found
 */
export class InvalidPart extends S3ServiceException {
  override readonly name = 'InvalidPart'

  constructor(options: S3ErrorOptions = {}) {
    super({
      message: 'One or more of the specified parts could not be found',
      $metadata: { httpStatusCode: 400 },
      ...options,
    })
    this.name = 'InvalidPart'
  }
}

/**
 * The list of parts was not in ascending order
 */
export class InvalidPartOrder extends S3ServiceException {
  override readonly name = 'InvalidPartOrder'

  constructor(options: S3ErrorOptions = {}) {
    super({
      message: 'The list of parts was not in ascending order',
      $metadata: { httpStatusCode: 400 },
      ...options,
    })
    this.name = 'InvalidPartOrder'
  }
}

/**
 * Entity too small error (part must be at least 5MB except last part)
 */
export class EntityTooSmall extends S3ServiceException {
  override readonly name = 'EntityTooSmall'

  constructor(options: S3ErrorOptions = {}) {
    super({
      message: 'Your proposed upload is smaller than the minimum allowed object size',
      $metadata: { httpStatusCode: 400 },
      ...options,
    })
    this.name = 'EntityTooSmall'
  }
}

/**
 * Entity too large error (single PUT limit is 5GB)
 */
export class EntityTooLarge extends S3ServiceException {
  override readonly name = 'EntityTooLarge'

  constructor(options: S3ErrorOptions = {}) {
    super({
      message: 'Your proposed upload exceeds the maximum allowed object size',
      $metadata: { httpStatusCode: 400 },
      ...options,
    })
    this.name = 'EntityTooLarge'
  }
}

// =============================================================================
// Access Errors
// =============================================================================

/**
 * Access denied
 */
export class AccessDenied extends S3ServiceException {
  override readonly name = 'AccessDenied'

  constructor(options: S3ErrorOptions = {}) {
    super({
      message: 'Access Denied',
      $metadata: { httpStatusCode: 403 },
      ...options,
    })
    this.name = 'AccessDenied'
  }
}

/**
 * Invalid access key ID
 */
export class InvalidAccessKeyId extends S3ServiceException {
  override readonly name = 'InvalidAccessKeyId'

  constructor(options: S3ErrorOptions = {}) {
    super({
      message: 'The AWS access key ID you provided does not exist in our records',
      $metadata: { httpStatusCode: 403 },
      ...options,
    })
    this.name = 'InvalidAccessKeyId'
  }
}

/**
 * Signature does not match
 */
export class SignatureDoesNotMatch extends S3ServiceException {
  override readonly name = 'SignatureDoesNotMatch'

  constructor(options: S3ErrorOptions = {}) {
    super({
      message: 'The request signature we calculated does not match the signature you provided',
      $metadata: { httpStatusCode: 403 },
      ...options,
    })
    this.name = 'SignatureDoesNotMatch'
  }
}

// =============================================================================
// Request Errors
// =============================================================================

/**
 * Invalid request
 */
export class InvalidRequest extends S3ServiceException {
  override readonly name = 'InvalidRequest'

  constructor(options: S3ErrorOptions = {}) {
    super({
      message: 'Invalid Request',
      $metadata: { httpStatusCode: 400 },
      ...options,
    })
    this.name = 'InvalidRequest'
  }
}

/**
 * Invalid bucket name
 */
export class InvalidBucketName extends S3ServiceException {
  override readonly name = 'InvalidBucketName'

  constructor(options: S3ErrorOptions = {}) {
    super({
      message: 'The specified bucket is not valid',
      $metadata: { httpStatusCode: 400 },
      ...options,
    })
    this.name = 'InvalidBucketName'
  }
}

/**
 * Invalid range
 */
export class InvalidRange extends S3ServiceException {
  override readonly name = 'InvalidRange'

  constructor(options: S3ErrorOptions = {}) {
    super({
      message: 'The requested range cannot be satisfied',
      $metadata: { httpStatusCode: 416 },
      ...options,
    })
    this.name = 'InvalidRange'
  }
}

/**
 * Precondition failed
 */
export class PreconditionFailed extends S3ServiceException {
  override readonly name = 'PreconditionFailed'

  constructor(options: S3ErrorOptions = {}) {
    super({
      message: 'At least one of the preconditions you specified did not hold',
      $metadata: { httpStatusCode: 412 },
      ...options,
    })
    this.name = 'PreconditionFailed'
  }
}

/**
 * Not modified
 */
export class NotModified extends S3ServiceException {
  override readonly name = 'NotModified'

  constructor(options: S3ErrorOptions = {}) {
    super({
      message: 'Not Modified',
      $metadata: { httpStatusCode: 304 },
      ...options,
    })
    this.name = 'NotModified'
  }
}

// =============================================================================
// Server Errors
// =============================================================================

/**
 * Internal error
 */
export class InternalError extends S3ServiceException {
  override readonly $fault: 'client' | 'server' = 'server'
  override readonly name = 'InternalError'

  constructor(options: S3ErrorOptions = {}) {
    super({
      message: 'We encountered an internal error. Please try again.',
      $metadata: { httpStatusCode: 500 },
      ...options,
    })
    this.name = 'InternalError'
  }
}

/**
 * Service unavailable
 */
export class ServiceUnavailable extends S3ServiceException {
  override readonly $fault: 'client' | 'server' = 'server'
  override readonly name = 'ServiceUnavailable'

  constructor(options: S3ErrorOptions = {}) {
    super({
      message: 'Service is unable to handle request',
      $metadata: { httpStatusCode: 503 },
      ...options,
    })
    this.name = 'ServiceUnavailable'
  }
}

/**
 * Slow down
 */
export class SlowDown extends S3ServiceException {
  override readonly $fault: 'client' | 'server' = 'server'
  override readonly name = 'SlowDown'

  constructor(options: S3ErrorOptions = {}) {
    super({
      message: 'Reduce your request rate',
      $metadata: { httpStatusCode: 503 },
      ...options,
    })
    this.name = 'SlowDown'
  }
}

// =============================================================================
// Configuration Errors
// =============================================================================

/**
 * No CORS configuration exists for the bucket
 */
export class NoSuchCORSConfiguration extends S3ServiceException {
  override readonly name = 'NoSuchCORSConfiguration'

  constructor(options: S3ErrorOptions = {}) {
    super({
      message: options.message || 'NoSuchCORSConfiguration: The CORS configuration does not exist',
      $metadata: { httpStatusCode: 404 },
      ...options,
    })
    this.name = 'NoSuchCORSConfiguration'
  }
}

/**
 * No lifecycle configuration exists for the bucket
 */
export class NoSuchLifecycleConfiguration extends S3ServiceException {
  override readonly name = 'NoSuchLifecycleConfiguration'

  constructor(options: S3ErrorOptions = {}) {
    super({
      message: options.message || 'NoSuchLifecycleConfiguration: The lifecycle configuration does not exist',
      $metadata: { httpStatusCode: 404 },
      ...options,
    })
    this.name = 'NoSuchLifecycleConfiguration'
  }
}

// =============================================================================
// Bucket Name Validation
// =============================================================================

/**
 * Validates an S3 bucket name according to AWS naming rules.
 *
 * Rules:
 * - Must be between 3 and 63 characters long
 * - Can only contain lowercase letters, numbers, hyphens, and periods
 * - Must begin and end with a letter or number
 * - Cannot contain consecutive periods
 * - Cannot be formatted as an IP address (e.g., 192.168.1.1)
 * - Cannot start with 'xn--' (IDN prefix)
 * - Cannot end with '-s3alias' (S3 access point alias suffix)
 *
 * @param name - The bucket name to validate
 * @returns true if valid
 * @throws InvalidBucketName if the name is invalid
 */
export function validateBucketName(name: string): boolean {
  // Check length (3-63 characters)
  if (name.length < 3) {
    throw new InvalidBucketName({
      message: 'Bucket name must be at least 3 characters long',
    })
  }
  if (name.length > 63) {
    throw new InvalidBucketName({
      message: 'Bucket name must be no more than 63 characters long',
    })
  }

  // Check for uppercase characters
  if (name !== name.toLowerCase()) {
    throw new InvalidBucketName({
      message: 'Bucket name must not contain uppercase characters',
    })
  }

  // Check for valid characters (lowercase letters, numbers, hyphens, periods)
  if (!/^[a-z0-9.-]+$/.test(name)) {
    throw new InvalidBucketName({
      message: 'Bucket name can only contain lowercase letters, numbers, hyphens, and periods',
    })
  }

  // Check if starts with a letter or number
  if (!/^[a-z0-9]/.test(name)) {
    throw new InvalidBucketName({
      message: 'Bucket name must start with a letter or number',
    })
  }

  // Check if ends with a letter or number
  if (!/[a-z0-9]$/.test(name)) {
    throw new InvalidBucketName({
      message: 'Bucket name must end with a letter or number',
    })
  }

  // Check for consecutive periods
  if (name.includes('..')) {
    throw new InvalidBucketName({
      message: 'Bucket name must not contain consecutive periods',
    })
  }

  // Check for IP address format
  if (/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(name)) {
    throw new InvalidBucketName({
      message: 'Bucket name must not be formatted as an IP address',
    })
  }

  // Check for xn-- prefix (IDN)
  if (name.startsWith('xn--')) {
    throw new InvalidBucketName({
      message: 'Bucket name must not start with the xn-- prefix',
    })
  }

  // Check for -s3alias suffix
  if (name.endsWith('-s3alias')) {
    throw new InvalidBucketName({
      message: 'Bucket name must not end with the -s3alias suffix',
    })
  }

  return true
}
